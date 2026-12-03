/**
 * TLV8 encoding used by HAP pair-setup and pair-verify messages:
 * 1-byte tag, 1-byte length, value, with values over 255 bytes split into consecutive fragments.
 */

/** HAP TLV8 tag numbers. */
export enum TlvTag {
  Method = 0x00,
  Identifier = 0x01,
  Salt = 0x02,
  PublicKey = 0x03,
  Proof = 0x04,
  EncryptedData = 0x05,
  SeqNo = 0x06,
  Error = 0x07,
  BackOff = 0x08,
  Certificate = 0x09,
  Signature = 0x0a,
  Permissions = 0x0b,
  FragmentData = 0x0c,
  FragmentLast = 0x0d,
  Name = 0x11,
  Flags = 0x13,
}

/** Decoded/encodable TLV map keyed by numeric tag (use `TlvTag` values). */
export type TlvData = Partial<Record<number, Buffer>>;

/**
 * Encode a tag map as TLV8. Values longer than 255 bytes are split into 255-byte fragments
 * with the same tag; an empty Buffer encodes as a zero-length item; undefined values are skipped.
 * Tags are emitted in ascending numeric order (JS integer-key ordering), not insertion order.
 */
export function tlvEncode(data: TlvData): Buffer {
  const parts: Buffer[] = [];
  for (const [tagStr, value] of Object.entries(data)) {
    const tag = Number(tagStr);
    if (!value) continue;
    let offset = 0;
    while (offset < value.length) {
      const chunkSize = Math.min(255, value.length - offset);
      const header = Buffer.from([tag, chunkSize]);
      parts.push(header, value.subarray(offset, offset + chunkSize));
      offset += chunkSize;
    }
    if (value.length === 0) {
      parts.push(Buffer.from([tag, 0]));
    }
  }
  return Buffer.concat(parts);
}

/**
 * Decode TLV8 into a tag map, joining repeated items with the same tag (reassembling
 * fragmented values). Each tag's fragments are joined once, at the end, so a value of many
 * fragments costs its size, not its size times its fragment count.
 * @throws if an item is truncated (header or value runs past the end of `buf`)
 */
export function tlvDecode(buf: Buffer): TlvData {
  const fragments = new Map<number, Buffer[]>();
  let offset = 0;
  while (offset < buf.length) {
    if (offset + 2 > buf.length) throw new Error('TLV truncated: missing length byte');
    const tag = buf[offset];
    const length = buf[offset + 1];
    if (offset + 2 + length > buf.length) throw new Error(`TLV truncated: tag ${tag} needs ${length} bytes`);
    const value = buf.subarray(offset + 2, offset + 2 + length);
    const parts = fragments.get(tag);
    if (parts) parts.push(value);
    else fragments.set(tag, [value]);
    offset += 2 + length;
  }
  const result: TlvData = {};
  for (const [tag, parts] of fragments) result[tag] = Buffer.concat(parts);
  return result;
}
