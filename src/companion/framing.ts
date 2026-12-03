/**
 * Companion protocol frame parser and encoder.
 * Frame format: 1-byte type + 3-byte big-endian payload length + payload.
 * Used unencrypted during pair-setup/pair-verify; CompanionSession reuses the header layout afterwards.
 */

import { ProtocolError } from '../errors.js';

/** Companion frame type byte (first byte of every frame header). */
export enum FrameType {
  /** Pair-setup, first message (M1). */
  PS_Start = 0x03,
  /** Pair-setup, every message after M1. */
  PS_Next = 0x04,
  /** Pair-verify, first message (M1). */
  PV_Start = 0x05,
  /** Pair-verify, every message after M1. */
  PV_Next = 0x06,
  /** Encrypted OPACK message, used once pair-verify has established session keys. */
  E_OPACK = 0x08,
}

/** One decoded frame: its type byte and the raw (still OPACK-encoded) payload. */
export interface Frame {
  type: FrameType;
  payload: Buffer;
}

/** Frame header length: 1 byte type + 3 bytes length. */
const HEADER_SIZE = 4;

/** Read one frame, with its payload pointing into the input buffer. */
export function readFrame(buffer: Buffer, maxLength: number, offset = 0): Frame | null {
  if (buffer.length - offset < HEADER_SIZE) return null;
  const length = buffer.readUIntBE(offset + 1, 3);
  if (length > maxLength) throw new ProtocolError(`A Companion frame of ${length} bytes is over the limit`);
  const end = offset + HEADER_SIZE + length;
  if (end > buffer.length) return null;
  return { type: buffer[offset] as FrameType, payload: buffer.subarray(offset + HEADER_SIZE, end) };
}

/**
 * Build a frame from a type and payload.
 * @throws {RangeError} if the payload does not fit the 3-byte length field (max 16 MiB - 1)
 */
export function encodeFrame(type: FrameType, payload: Buffer): Buffer {
  if (payload.length > 0xffffff) {
    throw new RangeError('Companion payload too large for a 3-byte frame length');
  }
  const header = Buffer.alloc(HEADER_SIZE);
  header[0] = type;
  // 3-byte big-endian length
  header[1] = (payload.length >> 16) & 0xff;
  header[2] = (payload.length >> 8) & 0xff;
  header[3] = payload.length & 0xff;
  return Buffer.concat([header, payload]);
}

/**
 * Split a byte stream into every complete frame it contains.
 * Payloads and the remainder are copies, so the caller may discard `buffer`.
 * @param maxLength The longest payload taken; a header that claims more throws at once, before
 *   its payload arrives.
 * @returns the complete frames, plus any trailing bytes of a partial frame to prepend to the next read
 * @throws ProtocolError on a frame longer than `maxLength`
 */
export function parseFrames(buffer: Buffer, maxLength = 0xffffff): { frames: Frame[]; remainder: Buffer } {
  const frames: Frame[] = [];
  let offset = 0;

  while (offset < buffer.length) {
    const frame = readFrame(buffer, maxLength, offset);
    if (!frame) break;
    frames.push({ type: frame.type, payload: Buffer.from(frame.payload) });
    offset += HEADER_SIZE + frame.payload.length;
  }

  return { frames, remainder: Buffer.from(buffer.subarray(offset)) };
}
