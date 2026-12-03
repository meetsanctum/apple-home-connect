/**
 * Transient pair-setup, as a HomePod takes it: HAP pair-setup's M1 to M4 with the fixed code
 * 3939 and a flag that asks for no long-term keys. A HomePod has no screen for a code and keeps no
 * pairing, so every connection pairs afresh; SRP's session key K then takes the place of
 * pair-verify's shared secret for every key derived after it.
 */
import { TlvTag, tlvEncode } from '../util/tlv.js';
import { SRPClient } from './srp.js';
import { readSetupChallenge, readTlv, TlvError } from './setup.js';
import { NotAllowed, ProtocolError, Refused } from '../errors.js';

/** The code every HomePod takes for a transient pairing. */
export const TRANSIENT_CODE = '3939';

/** Pair-setup's flag for a pairing that leaves no keys behind. */
const TRANSIENT_FLAG = 0x10;

/** One transient pair-setup. */
export class TransientExchange {
  private readonly srp = new SRPClient();

  /** M1: pair with the fixed code (method 0), leaving no keys. */
  m1(): Buffer {
    return tlvEncode({
      [TlvTag.Method]: Buffer.from([0x00]),
      [TlvTag.SeqNo]: Buffer.from([0x01]),
      [TlvTag.Flags]: Buffer.from([TRANSIENT_FLAG]),
    });
  }

  /**
   * M3 from the box's M2: SRP's public key and proof with the fixed code.
   * @throws NotAllowed where the box refuses in M2, as a HomePod's speaker access does;
   *   ProtocolError where M2 holds no usable SRP value
   */
  m3(m2Body: Buffer): Buffer {
    const challenge = readSetupChallenge(m2Body);
    try {
      this.srp.init(challenge.salt, TRANSIENT_CODE);
      this.srp.setServerPublicKey(challenge.serverPublicKey);
      return tlvEncode({
        [TlvTag.SeqNo]: Buffer.from([0x03]),
        [TlvTag.PublicKey]: this.srp.getPublicKey(),
        [TlvTag.Proof]: this.srp.computeProof(),
      });
    } catch (error) {
      throw new ProtocolError('Pair-setup M2 holds an unusable SRP value', { cause: error });
    }
  }

  /**
   * Checks the box's proof in M4, and answers SRP's session key K, the secret every key of the
   * session comes from.
   * @throws NotAllowed where the box refuses the fixed code, Refused on another error,
   *   ProtocolError where its proof is missing or wrong
   */
  m4(m4Body: Buffer): Buffer {
    const m4 = readTlv(m4Body, 'Pair-setup M4');
    const error = m4[TlvTag.Error]?.[0];
    // The code is fixed, so a refusal of it is the box declining this client, not a typo.
    if (error === TlvError.Authentication) throw new NotAllowed("The box doesn't let this client connect");
    if (error !== undefined) throw new Refused(`The box ended pairing (error ${error})`);
    const proof = m4[TlvTag.Proof];
    if (!proof) throw new ProtocolError('Pair-setup M4 has no proof');
    try {
      this.srp.verifyServerProof(proof);
    } catch (cause) {
      throw new ProtocolError("The box's pair-setup proof is wrong", { cause });
    }
    return Buffer.from(this.srp.getSharedSecret());
  }
}
