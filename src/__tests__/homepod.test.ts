/** A HomePod's player end to end, against a fake HomePod on localhost. */
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { connectHomePod, connectPlayer, pairAirPlay } from '../index.js';
import { NotAllowed, ProtocolError, Refused } from '../errors.js';
import { MessageType } from '../mrp/messages.js';
import { TlvTag, tlvDecode, tlvEncode } from '../util/tlv.js';
import { FakeAirPlay } from './fake-box.js';
import type { Player } from '../types.js';

const open: { close(): void }[] = [];
const boxes: FakeAirPlay[] = [];
afterEach(async () => {
  for (const each of open.splice(0)) each.close();
  for (const box of boxes.splice(0)) await box.stop();
});

async function homePod(volume = 0.25): Promise<FakeAirPlay> {
  const box = await new FakeAirPlay().start();
  box.volume = volume;
  boxes.push(box);
  return box;
}
const endpoint = (box: FakeAirPlay) => ({ address: '127.0.0.1', port: box.port });
const kept = (player: Player): Player => { open.push(player); return player; };
const until = async (check: () => boolean): Promise<void> => {
  const end = Date.now() + 2000;
  while (!check()) {
    if (Date.now() > end) throw new Error('Timed out waiting');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
};

describe('connectHomePod', () => {
  it('pairs without a code or keys, asking for a transient pairing, and opens the player', async () => {
    const box = await homePod();
    const player = kept(await connectHomePod(endpoint(box)));
    expect(box.pairingRequests).toEqual([{ path: '/pair-setup', hkp: '4' }, { path: '/pair-setup', hkp: '4' }]);
    expect(player.power).toBe('on');
    expect(player.playing.state).toBe('unknown');
  });

  it('pairs afresh on every connection, as a HomePod keeps no pairing', async () => {
    const box = await homePod();
    kept(await connectHomePod(endpoint(box))).close();
    kept(await connectHomePod(endpoint(box)));
    expect(box.pairingRequests.filter(each => each.path === '/pair-setup')).toHaveLength(4);
    expect(box.hap.clients.size).toBe(0);
  });

  it.each([42, 0])('opens with its volume already read at %i', async level => {
    const box = await homePod(level / 100);
    const player = kept(await connectHomePod(endpoint(box)));
    expect(player.volume).toBe(level);
  });

  it('sets its volume, and follows the level the HomePod then says', async () => {
    const box = await homePod(0.42);
    box.handlers.delete(MessageType.SetVolume);
    const player = kept(await connectHomePod(endpoint(box)));
    const levels: (number | null)[] = [];
    player.on('change', () => levels.push(player.volume));
    await player.setVolume(30);
    await until(() => box.received.some(each => each.type === MessageType.SetVolume));
    const sent = box.received.find(each => each.type === MessageType.SetVolume)?.['.setVolumeMessage'];
    expect(sent?.outputDeviceUID).toBe(box.outputId);
    expect(sent?.volume).toBeCloseTo(0.3);
    expect(player.volume).toBe(42);
    expect(levels).toEqual([]);

    box.push({ type: MessageType.VolumeDidChange, '.volumeDidChangeMessage': { outputDeviceUID: box.outputId, volume: 0.32 } });
    await until(() => levels.length > 0);
    expect(player.volume).toBe(32);
    expect(levels).toEqual([32]);
  });

  it('turns down a level outside 0 to 100', async () => {
    const player = kept(await connectHomePod(endpoint(await homePod())));
    await expect(player.setVolume(101)).rejects.toThrow(RangeError);
    await expect(player.setVolume(Number.NaN)).rejects.toThrow(RangeError);
  });

  it("follows what plays, as a station's live item", async () => {
    const box = await homePod();
    box.nowPlaying = {
      playbackState: 2,
      playerPath: { client: { bundleIdentifier: 'com.apple.Music', displayName: 'Music' }, player: { identifier: 'MediaRemote-DefaultPlayer' } },
      playbackQueue: { location: 0, contentItems: [{ identifier: 'station::STREAM', metadata: { title: 'A Song', isAlwaysLive: true, elapsedTime: 171, mediaType: 1 } }] },
    };
    const player = kept(await connectHomePod(endpoint(box)));
    expect(player.playing).toMatchObject({ state: 'paused', title: 'A Song', live: true, position: 171 });
  });

  it('reads a refusal in pairing as speaker access not allowing it', async () => {
    const m2 = await homePod();
    m2.hap.transientError = { step: 2, code: 2 };
    await expect(connectHomePod(endpoint(m2))).rejects.toThrow(NotAllowed);
    const m4 = await homePod();
    m4.hap.transientError = { step: 4, code: 2 };
    await expect(connectHomePod(endpoint(m4))).rejects.toThrow(NotAllowed);
    const status = await homePod();
    status.transientStatus = 470;
    await expect(connectHomePod(endpoint(status))).rejects.toThrow(NotAllowed);
  });

  it('reads another refusal as refused', async () => {
    const box = await homePod();
    box.hap.transientError = { step: 4, code: 7 };
    await expect(connectHomePod(endpoint(box))).rejects.toThrow(Refused);
    const status = await homePod();
    status.transientStatus = 500;
    const error = await connectHomePod(endpoint(status)).catch(caught => caught);
    expect(error).toBeInstanceOf(Refused);
    expect(error).not.toBeInstanceOf(NotAllowed);
  });

  it("refuses a box that can't prove the fixed code", async () => {
    const box = await homePod();
    const real = box.hap.transient.bind(box.hap);
    box.hap.transient = () => {
      const setup = real();
      return {
        step: body => {
          const reply = tlvDecode(setup.step(body));
          if (reply[TlvTag.Proof]) reply[TlvTag.Proof] = randomBytes(64);
          return tlvEncode(reply);
        },
      };
    };
    await expect(connectHomePod(endpoint(box))).rejects.toThrow(ProtocolError);
  });
});

describe("an Apple TV's player", () => {
  it('pairs with keys as before, and says it takes no level where its sound goes over HDMI', async () => {
    const box = await new FakeAirPlay().start();
    boxes.push(box);
    const keys = await (await pairAirPlay(endpoint(box))).finish('1234');
    const player = kept(await connectPlayer(endpoint(box), keys));
    expect(box.pairingRequests.filter(each => each.path === '/pair-verify').map(each => each.hkp)).toEqual(['3', '3']);
    expect(player.volume).toBeNull();
    await expect(player.setVolume(20)).rejects.toThrow(Refused);
  });
});
