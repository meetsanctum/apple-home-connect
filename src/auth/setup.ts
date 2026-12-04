/**
 * HAP pair-setup's messages (M1 to M6), apart from how they travel: AirPlay posts them over
 * HTTP, Companion wraps them in frames. SRP-6a with the code on the box's screen proves both
 * sides saw it; then each side sends its long-term Ed25519 key, encrypted and signed.
 */
import { generateKeyPairSync, sign, randomUUID } from 'node:crypto';
import { TlvTag, tlvEncode, tlvDecode, type TlvData } from '../util/tlv.js';
import { hkdfSha512, encryptChaCha20, decryptChaCha20, ed25519PrivateKeyFromSeed } from '../util/crypto.js';
import { SRPClient } from './srp.js';
import { MAX_PAIRING_MESSAGE } from '../limits.js';
import { NotAllowed, ProtocolError, Refused, WrongCode } from '../errors.js';
import { opackEncode } from '../companion/opack.js';
import type { HAPCredentials } from './types.js';

/** HAP's TLV error codes. */
export enum TlvError {
  Unknown = 1,
  Authentication = 2,
  Backoff = 3,
  MaxPeers = 4,
  MaxTries = 5,
  Unavailable = 6,
  Busy = 7,
}

/** A pairing message's TLV, refusing one larger than any box sends. */
export function readTlv(body: Buffer, step: string): TlvData {
  if (body.length > MAX_PAIRING_MESSAGE) throw new ProtocolError(`${step} is ${body.length} bytes, more than a pairing message takes`);
  try {
    return tlvDecode(body);
  } catch (error) {
    throw new ProtocolError(`${step} isn't a TLV`, { cause: error });
  }
}

const errorOf = (tlv: TlvData): number | undefined => tlv[TlvTag.Error]?.[0];

interface SetupChallenge {
  salt: Buffer;
  serverPublicKey: Buffer;
}

/** Read the SRP challenge before asking the caller for the pairing code. */
export function readSetupChallenge(body: Buffer): SetupChallenge {
  const m2 = readTlv(body, 'Pair-setup M2');
  const error = errorOf(m2);
  if (error !== undefined) {
    throw new NotAllowed(error === TlvError.MaxPeers
      ? 'The box has no room for another pairing'
      : error === TlvError.Busy ? 'The box is pairing with someone else' : `The box refused to pair (error ${error})`);
  }
  const salt = m2[TlvTag.Salt];
  const serverPublicKey = m2[TlvTag.PublicKey];
  if (!salt?.length || !serverPublicKey?.length) throw new ProtocolError('Pair-setup M2 has no salt or public key');
  return { salt, serverPublicKey };
}

/** Build M3 with SRP's public key and proof. */
export function buildSetupProof(srp: SRPClient, code: string, { salt, serverPublicKey }: SetupChallenge): Buffer {
  try {
    srp.init(salt, code);
    srp.setServerPublicKey(serverPublicKey);
    return tlvEncode({
      [TlvTag.SeqNo]: Buffer.from([0x03]),
      [TlvTag.PublicKey]: srp.getPublicKey(),
      [TlvTag.Proof]: srp.computeProof(),
    });
  } catch (cause) {
    throw new ProtocolError('Pair-setup M2 holds an unusable SRP value', { cause });
  }
}

/** Verify the server proof in M4 and return the SRP session key. */
export function verifySetupProof(srp: SRPClient, m4: TlvData): Buffer {
  const proof = m4[TlvTag.Proof];
  if (!proof) throw new ProtocolError('Pair-setup M4 has no proof');
  try {
    srp.verifyServerProof(proof);
  } catch (cause) {
    throw new ProtocolError("The box's pair-setup proof is wrong", { cause });
  }
  return srp.getSharedSecret();
}

/** Split HAP's sealed data into ciphertext and its 16-byte tag. */
export function opened(key: Buffer, nonceLabel: string, sealed: Buffer, step: string): Buffer {
  if (sealed.length < 16) throw new ProtocolError(`${step}'s sealed data is too short`);
  const nonce = Buffer.alloc(12);
  nonce.write(nonceLabel, 4);
  try {
    return decryptChaCha20(key, nonce, sealed.subarray(0, -16), sealed.subarray(-16), Buffer.alloc(0));
  } catch (error) {
    throw new ProtocolError(`${step} didn't decrypt`, { cause: error });
  }
}

/** HAP's sealed data: ChaCha20-Poly1305 with a labelled nonce, tag appended. */
export function sealed(key: Buffer, nonceLabel: string, plaintext: Buffer): Buffer {
  const nonce = Buffer.alloc(12);
  nonce.write(nonceLabel, 4);
  const { ciphertext, tag } = encryptChaCha20(key, nonce, plaintext, Buffer.alloc(0));
  return Buffer.concat([ciphertext, tag]);
}

/** One pair-setup, with a fresh client id and key pair that end up in its credentials. */
export class SetupExchange {
  readonly clientId = randomUUID();
  private readonly secretKey: Buffer;
  private readonly publicKey: Buffer;
  private readonly srp = new SRPClient();
  private sessionKey?: Buffer;

  /** @param name What the box lists this pairing as; Companion shows it under Remote App and Devices. */
  constructor(private readonly name?: string) {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    this.publicKey = Buffer.from(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32));
    this.secretKey = Buffer.from(privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32));
  }

  /** M1: asks to pair with a code (method 0). */
  m1(): Buffer {
    return tlvEncode({ [TlvTag.Method]: Buffer.from([0x00]), [TlvTag.SeqNo]: Buffer.from([0x01]) });
  }

  /**
   * M3 from the code and the box's M2: SRP's public key and proof.
   * @throws ProtocolError where M2 holds an unusable SRP value
   */
  m3(code: string, challenge: SetupChallenge): Buffer {
    return buildSetupProof(this.srp, code, challenge);
  }

  /**
   * Checks the box's proof in M4.
   * @throws WrongCode where the code didn't match, ProtocolError where the box's proof is wrong
   */
  m4(m4Body: Buffer): void {
    const m4 = readTlv(m4Body, 'Pair-setup M4');
    const error = errorOf(m4);
    if (error === TlvError.Authentication) throw new WrongCode("That code didn't match");
    if (error !== undefined) throw new Refused(`The box ended pairing (error ${error})`);
    this.sessionKey = verifySetupProof(this.srp, m4);
  }

  private async encryptionKey(): Promise<Buffer> {
    if (!this.sessionKey) throw new Error('Pair-setup M5 before M4');
    return hkdfSha512(this.sessionKey, 'Pair-Setup-Encrypt-Salt', 'Pair-Setup-Encrypt-Info', 32);
  }

  /** M5: this client's id and public key, signed and sealed. */
  async m5(): Promise<Buffer> {
    if (!this.sessionKey) throw new Error('Pair-setup M5 before M4');
    const signingKey = await hkdfSha512(this.sessionKey, 'Pair-Setup-Controller-Sign-Salt', 'Pair-Setup-Controller-Sign-Info', 32);
    const id = Buffer.from(this.clientId);
    const signature = sign(null, Buffer.concat([signingKey, id, this.publicKey]), ed25519PrivateKeyFromSeed(this.secretKey));
    const inner = tlvEncode({
      [TlvTag.Identifier]: id,
      [TlvTag.PublicKey]: this.publicKey,
      [TlvTag.Signature]: signature,
      ...(this.name ? { [TlvTag.Name]: opackEncode(new Map([['name', this.name]])) } : {}),
    });
    return tlvEncode({
      [TlvTag.SeqNo]: Buffer.from([0x05]),
      [TlvTag.EncryptedData]: sealed(await this.encryptionKey(), 'PS-Msg05', inner),
    });
  }

  /**
   * The box's id and public key from M6, as long-term credentials. SRP has already proved the
   * box saw the code, and only it holds the key M6 is sealed with.
   * @throws Refused where the box ends pairing, ProtocolError where M6 is malformed
   */
  async m6(m6Body: Buffer): Promise<HAPCredentials> {
    const m6 = readTlv(m6Body, 'Pair-setup M6');
    const error = errorOf(m6);
    if (error !== undefined) throw new Refused(`The box ended pairing (error ${error})`);
    const sealedData = m6[TlvTag.EncryptedData];
    if (!sealedData) throw new ProtocolError('Pair-setup M6 has no sealed data');
    const inner = readTlv(opened(await this.encryptionKey(), 'PS-Msg06', sealedData, 'Pair-setup M6'), 'Pair-setup M6');
    const serverId = inner[TlvTag.Identifier];
    const serverLTPK = inner[TlvTag.PublicKey];
    if (!serverId || serverId.length === 0 || serverId.length > 256 || serverLTPK?.length !== 32) {
      throw new ProtocolError('Pair-setup M6 has no usable id or public key');
    }
    return {
      clientId: this.clientId,
      clientLTSK: this.secretKey,
      clientLTPK: this.publicKey,
      serverLTPK: Buffer.from(serverLTPK),
      serverId: serverId.toString('utf-8'),
    };
  }
}
