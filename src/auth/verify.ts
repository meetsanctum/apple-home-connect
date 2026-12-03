/**
 * HAP pair-verify's messages (M1 to M4), apart from how they travel: each side proves it holds
 * the long-term key from pair-setup, and an X25519 exchange gives the session's shared secret.
 * AirPlay posts them on its control socket, Companion wraps them in frames.
 */
import { generateKeyPairSync, diffieHellman, sign, verify, type KeyObject } from 'node:crypto';
import { TlvTag, tlvEncode } from '../util/tlv.js';
import { hkdfSha512, x25519PublicKeyFromRaw, ed25519PublicKeyFromRaw, ed25519PrivateKeyFromSeed } from '../util/crypto.js';
import { readTlv, opened, sealed, TlvError } from './setup.js';
import { PairingLost, ProtocolError, Refused } from '../errors.js';
import type { HAPCredentials } from './types.js';

/** One pair-verify with stored credentials. */
export class VerifyExchange {
  private readonly privateKey: KeyObject;
  private readonly publicKey: Buffer;
  private secret?: Buffer;

  constructor(private readonly credentials: HAPCredentials) {
    const { publicKey, privateKey } = generateKeyPairSync('x25519');
    this.privateKey = privateKey;
    this.publicKey = Buffer.from(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32));
  }

  /** M1: this side's ephemeral public key. */
  m1(): Buffer {
    return tlvEncode({ [TlvTag.SeqNo]: Buffer.from([0x01]), [TlvTag.PublicKey]: this.publicKey });
  }

  /**
   * M3 from the box's M2, once its signature proves it holds the key from pair-setup.
   * @throws PairingLost where the box doesn't know these keys or isn't the box they came from,
   *   Refused, ProtocolError where M2 is malformed
   */
  async m3(m2Body: Buffer): Promise<Buffer> {
    const m2 = readTlv(m2Body, 'Pair-verify M2');
    const error = m2[TlvTag.Error]?.[0];
    // The box's word is unsigned, but it is the only sign that a pairing was removed on it.
    // Anything at its address can send it, so it's unproven.
    if (error === TlvError.Authentication) throw new PairingLost("The box doesn't know these keys", { proven: false });
    if (error !== undefined) throw new Refused(`The box refused pair-verify (error ${error})`);
    const serverPublicKey = m2[TlvTag.PublicKey];
    const sealedData = m2[TlvTag.EncryptedData];
    if (serverPublicKey?.length !== 32 || !sealedData) throw new ProtocolError('Pair-verify M2 has no public key or sealed data');

    let shared: Buffer;
    try {
      shared = diffieHellman({ privateKey: this.privateKey, publicKey: x25519PublicKeyFromRaw(serverPublicKey) });
    } catch (cause) {
      throw new ProtocolError("Pair-verify M2's public key is unusable", { cause });
    }
    const sessionKey = await hkdfSha512(shared, 'Pair-Verify-Encrypt-Salt', 'Pair-Verify-Encrypt-Info', 32);
    const inner = readTlv(opened(sessionKey, 'PV-Msg02', sealedData, 'Pair-verify M2'), 'Pair-verify M2');
    const serverId = inner[TlvTag.Identifier];
    const signature = inner[TlvTag.Signature];
    if (!serverId || !signature) throw new ProtocolError('Pair-verify M2 has no id or signature');

    let valid = false;
    try {
      valid = verify(null, Buffer.concat([serverPublicKey, serverId, this.publicKey]), ed25519PublicKeyFromRaw(this.credentials.serverLTPK), signature);
    } catch {
      valid = false;
    }
    // A box that was reset has a new long-term key and signs with it; so does another device.
    if (!valid) throw new PairingLost("The box's signature doesn't match the key it paired with", { proven: false });

    const id = Buffer.from(this.credentials.clientId);
    const proof = sign(null, Buffer.concat([this.publicKey, id, serverPublicKey]), ed25519PrivateKeyFromSeed(this.credentials.clientLTSK));
    this.secret = Buffer.from(shared);
    return tlvEncode({
      [TlvTag.SeqNo]: Buffer.from([0x03]),
      [TlvTag.EncryptedData]: sealed(sessionKey, 'PV-Msg03', tlvEncode({ [TlvTag.Identifier]: id, [TlvTag.Signature]: proof })),
    });
  }

  /**
   * Checks M4, and answers the session's shared secret.
   * @throws PairingLost where the box doesn't know this client's keys, Refused
   */
  m4(m4Body: Buffer): Buffer {
    const m4 = readTlv(m4Body, 'Pair-verify M4');
    const error = m4[TlvTag.Error]?.[0];
    // M2's signature proves who sent M2. M4's error is unsigned and unencrypted.
    if (error === TlvError.Authentication) throw new PairingLost("The box doesn't know these keys", { proven: false });
    if (error !== undefined && error !== 0) throw new Refused(`The box refused pair-verify (error ${error})`);
    if (!this.secret) throw new Error('Pair-verify M4 before M3');
    return this.secret;
  }
}
