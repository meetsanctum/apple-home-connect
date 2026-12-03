/**
 * AirPlay DataStream framing for the MRP-over-AirPlay data channel: a 32-byte header
 * followed by a binary plist whose `params.data` holds one or more varint-length-prefixed protobufs.
 */

import bplistCreator from 'bplist-creator';
import { MAX_DATA_FRAME } from '../limits.js';
import { parsePlist } from './plist.js';

/** What reading one frame's property list may cost: its bytes, copied, and its objects. */
const PLIST_WORK = 2 * MAX_DATA_FRAME;
import { ProtocolError } from '../errors.js';
import { MRPMessage } from '../mrp/messages.js';

/** Encode a non-negative integer (up to 2^32 - 1) as a protobuf-style unsigned varint. */
export function encodeVarint(value: number): Buffer {
  const bytes: number[] = [];
  while (value > 0x7f) {
    bytes.push((value & 0x7f) | 0x80);
    value >>>= 7;
  }
  bytes.push(value & 0x7f);
  return Buffer.from(bytes);
}

/**
 * Decode a protobuf-style unsigned varint at `offset`. Exact up to 2^53
 * (Number.MAX_SAFE_INTEGER). Stops at end of buffer if no terminator is found.
 */
export function decodeVarint(buf: Buffer, offset = 0): { value: number; bytesRead: number } {
  let value = 0;
  let shift = 0;
  let bytesRead = 0;

  while (offset + bytesRead < buf.length) {
    const byte = buf[offset + bytesRead];
    value += (byte & 0x7f) * 2 ** shift;  // not `<<`: bitwise ops truncate to int32
    bytesRead++;
    if ((byte & 0x80) === 0) break;
    shift += 7;
  }

  return { value, bytesRead };
}

/**
 * Read one varint-length-prefixed entry at `offset`. Returns null while the prefix or body is
 * incomplete; throws on a prefix over 4 bytes or a length over a frame's limit, which never complete.
 */
export function readLengthPrefixed(buf: Buffer, offset = 0): { data: Buffer; next: number } | null {
  const { value: size, bytesRead: prefix } = decodeVarint(buf, offset);
  if (prefix > 4 || size > MAX_DATA_FRAME) throw new ProtocolError('An MRP message is over the limit');
  if (prefix === 0 || buf[offset + prefix - 1] & 0x80 || buf.length < offset + prefix + size) return null;
  return { data: buf.subarray(offset + prefix, offset + prefix + size), next: offset + prefix + size };
}

/**
 * Split DataStream `params.data` into protobufs. A prefixed envelope can carry a type or a
 * correlated error without a type. An unprefixed envelope with the type tag takes the rest.
 */
function splitProtobufs(data: Buffer): Buffer[] {
  const messages: Buffer[] = [];
  try {
    for (let offset = 0; offset < data.length;) {
      const entry = readLengthPrefixed(data, offset);
      const startsWithType = data[offset] === 0x08;
      if (entry && ((!startsWithType && entry.data[0] === 0x08) || isUntypedError(entry.data))) {
        messages.push(entry.data);
        offset = entry.next;
        continue;
      }
      if (startsWithType) messages.push(data.subarray(offset));
      break;
    }
  } catch { /* oversized prefix: keep earlier messages */ }
  return messages;
}

function isUntypedError(data: Buffer): boolean {
  if (data[0] === 0x08) return false;
  try {
    const { type, identifier, errorCode } = MRPMessage.decode(data);
    return type === undefined && Boolean(identifier) && errorCode !== undefined && errorCode !== 0;
  } catch {
    return false;
  }
}

/**
 * Header layout: size (4B BE, includes header) | message type (12B, "sync"/"rply" + NULs) |
 * command (4B) | seqno (8B BE) | padding (4B).
 */
const HEADER_SIZE = 32;
const MESSAGE_TYPE = Buffer.from('sync\0\0\0\0\0\0\0\0', 'binary');  // "sync" + 8 null bytes = 12 bytes
const COMMAND = Buffer.from('comm', 'ascii');  // 4 bytes

/**
 * Sequence number for every outgoing sync frame: one random value in
 * [0x100000000, 0x1FFFFFFFF) chosen at module load and reused for all messages (never incremented).
 */
const globalSeqno = BigInt(0x100000000) + BigInt(Math.floor(Math.random() * 0xFFFFFFFF));

/** Wrap encoded MRP protobuf messages, each varint-length-prefixed, in one DataStream "sync"/"comm" frame. */
export function buildDataStreamFrame(...protobufs: Buffer[]): Buffer {
  const prefixedData = Buffer.concat(protobufs.flatMap(protobuf => [encodeVarint(protobuf.length), protobuf]));

  const plistPayload = bplistCreator({
    params: {
      data: prefixedData,
    },
  });

  const totalSize = HEADER_SIZE + plistPayload.length;
  const header = Buffer.alloc(HEADER_SIZE);

  let offset = 0;
  // size (4B BE): total frame size including header
  header.writeUInt32BE(totalSize, offset);
  offset += 4;

  // message_type (12B): "sync" + 8 null bytes
  MESSAGE_TYPE.copy(header, offset);
  offset += 12;

  // command (4B): "comm"
  COMMAND.copy(header, offset);
  offset += 4;

  // seqno (8B BE): same value for all outgoing messages
  header.writeBigUInt64BE(globalSeqno, offset);
  offset += 8;

  // padding (4B): zeros (already zero from alloc)

  return Buffer.concat([header, plistPayload]);
}

/** A DataStream frame decoded by `parseDataStreamFrame`. */
export interface ParsedDataStreamFrame {
  /** Any type other than "rply" is reported as "sync". */
  messageType: 'sync' | 'rply';
  /** Every MRP protobuf in `params.data`, in wire order; a frame may batch several. Empty when there is no `params.data` or the plist is unparseable. */
  protobufMessages: Buffer[];
  seqno: bigint;
  /** Bytes the frame occupies in the input, header included; advance the buffer by this much. */
  totalSize: number;
}

/**
 * Parse one frame starting at `offset`. Returns null if the buffer does not yet hold the
 * whole frame; sizes smaller than the header or above MAX_DATA_FRAME throw ProtocolError. A property list that can't be read gives a frame with no protobufs.
 */
export function parseDataStreamFrame(buf: Buffer, offset = 0): ParsedDataStreamFrame | null {
  if (buf.length - offset < HEADER_SIZE) return null;

  const totalSize = buf.readUInt32BE(offset);
  if (totalSize > MAX_DATA_FRAME) throw new ProtocolError(`A DataStream frame of ${totalSize} bytes is over the limit`);
  if (totalSize < HEADER_SIZE) throw new ProtocolError(`A DataStream frame of ${totalSize} bytes is smaller than its header`);
  if (buf.length - offset < totalSize) return null;

  const messageTypeStr = buf.subarray(offset + 4, offset + 8).toString('ascii');
  const messageType = messageTypeStr === 'rply' ? 'rply' as const : 'sync' as const;
  const seqno = buf.readBigUInt64BE(offset + 20);

  if (totalSize <= HEADER_SIZE) {
    return { messageType, protobufMessages: [], seqno, totalSize };
  }

  const plistBuf = buf.subarray(offset + HEADER_SIZE, offset + totalSize);

  // A bounded reader: a few bytes of shared references would otherwise cost exponential work.
  const payload = parsePlist(plistBuf, PLIST_WORK);
  const params = payload instanceof Map ? payload.get('params') : undefined;
  const data = params instanceof Map ? params.get('data') : undefined;
  if (!(data instanceof Uint8Array)) {
    // An empty payload, as a rply's, or one that couldn't be read.
    return { messageType, protobufMessages: [], seqno, totalSize };
  }
  return { messageType, protobufMessages: splitProtobufs(Buffer.from(data.buffer, data.byteOffset, data.byteLength)), seqno, totalSize };
}

/** Build a header-only "rply" frame acknowledging the received sync frame with `seqno`. */
export function buildDataStreamReply(seqno: bigint): Buffer {
  const REPLY_TYPE = Buffer.from('rply\0\0\0\0\0\0\0\0', 'binary');
  const header = Buffer.alloc(HEADER_SIZE);

  let offset = 0;
  header.writeUInt32BE(HEADER_SIZE, offset);  // size = just the header, no payload
  offset += 4;
  REPLY_TYPE.copy(header, offset);
  offset += 12;
  // command: 4 null bytes
  offset += 4;
  header.writeBigUInt64BE(seqno, offset);
  // padding remains zero

  return header;
}
