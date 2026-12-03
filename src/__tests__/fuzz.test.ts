/**
 * Every parser that reads bytes from the network, fed random and mutated input: each returns or
 * throws an Error, quickly, and never anything else.
 */
import { describe, expect, it } from 'vitest';
import { opackDecode, opackEncode, type OpackValue } from '../companion/opack.js';
import { parseFrames, encodeFrame, FrameType } from '../companion/framing.js';
import { tlvDecode, tlvEncode, TlvTag } from '../util/tlv.js';
import { parseDataStreamFrame, buildDataStreamFrame } from '../util/data-stream.js';
import { parseHTTPMessage } from '../airplay/http-message.js';
import { MRPMessage, MessageType } from '../mrp/messages.js';
import { nowPlayingDataOf } from '../mrp/packed-info.js';
import { tvAppEpisode } from '../mrp/__tests__/packed-info-fixtures.js';
import { AppleHomeError, ProtocolError } from '../errors.js';
import { TransientExchange } from '../auth/transient.js';
import { VolumeState } from '../mrp/volume.js';

/** A small seeded generator, so a failure repeats. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

function inputs(seeds: Buffer[], count: number, seed = 1): Buffer[] {
  const next = random(seed);
  const out: Buffer[] = [];
  for (let i = 0; i < count; i++) {
    if (i % 3 === 0) {
      const bytes = Buffer.alloc(Math.floor(next() * 64));
      for (let j = 0; j < bytes.length; j++) bytes[j] = Math.floor(next() * 256);
      out.push(bytes);
      continue;
    }
    const base = Buffer.from(seeds[Math.floor(next() * seeds.length)]!);
    const flips = 1 + Math.floor(next() * 4);
    for (let j = 0; j < flips && base.length; j++) base[Math.floor(next() * base.length)] = Math.floor(next() * 256);
    out.push(next() < 0.3 ? base.subarray(0, Math.floor(next() * base.length)) : base);
  }
  return out;
}

function survives(parse: (input: Buffer) => unknown, seeds: Buffer[], count = 2000): void {
  const started = Date.now();
  for (const input of inputs(seeds, count)) {
    try {
      parse(input);
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
    }
  }
  expect(Date.now() - started).toBeLessThan(5000);
}

/** Passes where `run` returns, or throws an instance of `type`. */
const throwsOnly = (type: new (...args: never[]) => Error) => (run: () => unknown): boolean => {
  try {
    run();
    return true;
  } catch (error) {
    return error instanceof type;
  }
};

describe('parsers on hostile input', () => {
  it('OPACK', () => {
    survives(opackDecode, [
      opackEncode(new Map<OpackValue, OpackValue>([['_i', 'SystemStatus'], ['_c', new Map<OpackValue, OpackValue>([['state', 3], ['list', [1, 'two', Buffer.alloc(3)]]])]])),
    ]);
  });

  it('OPACK nested past its limit is refused', () => {
    // 100 arrays, each holding the next: 0xd1 is an array of one.
    const deep = Buffer.concat([Buffer.alloc(100, 0xd1), Buffer.from([0x08])]);
    expect(() => opackDecode(deep)).toThrow(ProtocolError);
  });

  it('Companion frames', () => {
    survives(input => parseFrames(input, 16 * 1024), [encodeFrame(FrameType.E_OPACK, Buffer.alloc(40, 1)), encodeFrame(FrameType.PS_Next, Buffer.alloc(0))]);
  });

  it('TLV', () => {
    survives(tlvDecode, [tlvEncode({ [TlvTag.SeqNo]: Buffer.from([2]), [TlvTag.PublicKey]: Buffer.alloc(300, 7) })]);
  });

  it('DataStream frames', () => {
    survives(input => parseDataStreamFrame(input, 0), [buildDataStreamFrame(MRPMessage.bare(MessageType.GetKeyboardSession))]);
  });

  it('RTSP and HTTP messages', () => {
    survives(input => parseHTTPMessage(input, 1024), [Buffer.from('RTSP/1.0 200 OK\r\nCSeq: 3\r\nContent-Length: 4\r\n\r\nbody')]);
  });

  it('MRP messages', () => {
    survives(MRPMessage.decode, [
      MRPMessage.deviceInfo({ uniqueIdentifier: 'client', name: 'Test' }),
      MRPMessage.sendCommand(45, { playbackPosition: 3 }),
    ]);
  });

  it("transient pair-setup replies throw only the library's errors", () => {
    const m2 = tlvEncode({ [TlvTag.SeqNo]: Buffer.from([2]), [TlvTag.Salt]: Buffer.alloc(16, 1), [TlvTag.PublicKey]: Buffer.alloc(384, 2) });
    const m4 = tlvEncode({ [TlvTag.SeqNo]: Buffer.from([4]), [TlvTag.Proof]: Buffer.alloc(64, 3) });
    // SRP's 3072-bit arithmetic makes each M3 take milliseconds, so fewer inputs here.
    for (const input of inputs([m2], 100)) expect(() => new TransientExchange().m3(input)).toSatisfy(throwsOnly(AppleHomeError));
    const exchange = new TransientExchange();
    exchange.m3(m2);
    for (const input of inputs([m4], 2000)) expect(() => exchange.m4(input)).toSatisfy(throwsOnly(AppleHomeError));
  });

  it('volume messages leave no level or one from 0 to 100', () => {
    const seeds = [
      MRPMessage.encode({ type: MessageType.DeviceInfo, '.deviceInfoMessage': { deviceUID: 'speaker', clusterID: 'pair' } }),
      MRPMessage.encode({ type: MessageType.VolumeControlAvailability, '.volumeControlAvailabilityMessage': { volumeControlAvailable: true, volumeCapabilities: 2 } }),
      MRPMessage.encode({ type: MessageType.VolumeDidChange, '.volumeDidChangeMessage': { volume: 0.5, outputDeviceUID: 'speaker' } }),
      MRPMessage.encode({ type: MessageType.VolumeDidChange, '.volumeDidChangeMessage': { volume: 0.5, outputDeviceUID: 'pair' } }),
      MRPMessage.encode({ type: MessageType.GetVolumeResult, '.getVolumeResultMessage': { volume: 0.25 } }),
    ];
    const volume = new VolumeState();
    for (const input of inputs(seeds, 2000)) {
      let message;
      try {
        message = MRPMessage.decode(input);
      } catch {
        continue;
      }
      volume.update(message);
      const output = volume.toAsk();
      if (output !== undefined) volume.answered(output, message['.getVolumeResultMessage']?.volume);
      const level = volume.level;
      expect(level === null || (level >= 0 && level <= 100)).toBe(true);
    }
  });

  it('packed now-playing info never throws', () => {
    for (const input of inputs([tvAppEpisode], 2000)) expect(() => nowPlayingDataOf(input)).not.toThrow();
  });
});
