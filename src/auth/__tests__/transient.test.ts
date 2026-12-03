/** Transient pair-setup's messages against a box's side of SRP, and how its refusals read. */
import { randomBytes } from 'node:crypto';
import { SRP, SrpServer } from 'fast-srp-hap';
import { describe, expect, it } from 'vitest';
import { TransientExchange, TRANSIENT_CODE } from '../transient.js';
import { TlvTag, tlvDecode, tlvEncode } from '../../util/tlv.js';
import { NotAllowed, ProtocolError, Refused } from '../../errors.js';

const seq = (n: number) => Buffer.from([n]);

/** The box's side, with a fixed salt and private value, as a HomePod answers. */
function box(code = TRANSIENT_CODE) {
  const salt = Buffer.alloc(16, 7);
  const server = new SrpServer(SRP.params.hap, salt, Buffer.from('Pair-Setup'), Buffer.from(code), Buffer.alloc(32, 9));
  return {
    m2: tlvEncode({ [TlvTag.SeqNo]: seq(2), [TlvTag.Salt]: salt, [TlvTag.PublicKey]: server.computeB() }),
    m4(m3: Buffer): { body: Buffer; key: Buffer } {
      const tlv = tlvDecode(m3);
      server.setA(tlv[TlvTag.PublicKey]!);
      server.checkM1(tlv[TlvTag.Proof]!);
      return { body: tlvEncode({ [TlvTag.SeqNo]: seq(4), [TlvTag.Proof]: server.computeM2() }), key: Buffer.from(server.computeK()) };
    },
  };
}

describe('transient pair-setup', () => {
  it('asks with method 0 and the transient flag, and nothing else', () => {
    expect(new TransientExchange().m1().toString('hex')).toBe('000100060101130110');
  });

  it('proves the fixed code and ends with the key the box derived', () => {
    const exchange = new TransientExchange();
    const homePod = box();
    const m3 = exchange.m3(homePod.m2);
    expect(tlvDecode(m3)[TlvTag.SeqNo]).toEqual(seq(3));
    const { body, key } = homePod.m4(m3);
    const secret = exchange.m4(body);
    expect(secret).toEqual(key);
    expect(secret).toHaveLength(64);
  });

  it("is refused by a box with another code, as one that doesn't take transient pairing", () => {
    const exchange = new TransientExchange();
    const other = box('1111');
    expect(() => other.m4(exchange.m3(other.m2))).toThrow();
  });

  it('reads a refusal in M2 as not allowed', () => {
    const m2 = tlvEncode({ [TlvTag.SeqNo]: seq(2), [TlvTag.Error]: Buffer.from([2]) });
    expect(() => new TransientExchange().m3(m2)).toThrow(NotAllowed);
  });

  it('reads authentication refused in M4 as not allowed, and other errors as refused', () => {
    const homePod = box();
    const exchange = new TransientExchange();
    exchange.m3(homePod.m2);
    expect(() => exchange.m4(tlvEncode({ [TlvTag.SeqNo]: seq(4), [TlvTag.Error]: Buffer.from([2]) }))).toThrow(NotAllowed);
    expect(() => exchange.m4(tlvEncode({ [TlvTag.SeqNo]: seq(4), [TlvTag.Error]: Buffer.from([7]) }))).toThrow(Refused);
  });

  it("refuses an M4 whose proof is missing or doesn't match", () => {
    const homePod = box();
    const exchange = new TransientExchange();
    exchange.m3(homePod.m2);
    expect(() => exchange.m4(tlvEncode({ [TlvTag.SeqNo]: seq(4) }))).toThrow(ProtocolError);
    expect(() => exchange.m4(tlvEncode({ [TlvTag.SeqNo]: seq(4), [TlvTag.Proof]: randomBytes(64) }))).toThrow(ProtocolError);
  });

  it('refuses an M2 with an unusable SRP value', () => {
    const m2 = tlvEncode({ [TlvTag.SeqNo]: seq(2), [TlvTag.Salt]: Buffer.alloc(16), [TlvTag.PublicKey]: Buffer.alloc(384) });
    expect(() => new TransientExchange().m3(m2)).toThrow(ProtocolError);
  });
});
