/** Regression tests for four decoding/resource bugs found during the documentation audit. */
import { describe, it, expect } from 'vitest';
import { randomBytes } from 'node:crypto';
import { decodeVarint } from '../util/data-stream.js';
import { tlvDecode } from '../util/tlv.js';
import { encodeFrame, FrameType } from '../companion/framing.js';

describe('decodeVarint', () => {
  it('decodes values at and above 2^31 without 32-bit overflow', () => {
    // 2^31 = varint 80 80 80 80 08; 2^35 = 80 80 80 80 80 01
    expect(decodeVarint(Buffer.from([0x80, 0x80, 0x80, 0x80, 0x08])).value).toBe(2 ** 31);
    expect(decodeVarint(Buffer.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x01])).value).toBe(2 ** 35);
  });
});

describe('tlvDecode', () => {
  it('throws on a truncated item instead of returning a short value', () => {
    expect(() => tlvDecode(Buffer.from([0x03, 0x05, 0xaa, 0xbb]))).toThrow(/truncated/i);
    expect(() => tlvDecode(Buffer.from([0x03]))).toThrow(/truncated/i);
  });
});

describe('encodeFrame', () => {
  it('rejects payloads that do not fit the 3-byte length field', () => {
    expect(() => encodeFrame(FrameType.E_OPACK, Buffer.alloc(0x1000000))).toThrow(RangeError);
  });
});
