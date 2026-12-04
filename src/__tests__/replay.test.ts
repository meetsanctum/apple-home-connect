/**
 * Replays: a session recorded from the fake box, scrubbed, gives the same result fed back through
 * the library; and every recording of a real box under recordings/ gives what it gave when it
 * was made.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { connectCompanion, connectPlayer, pairAirPlay, pairCompanion } from '../index.js';
import { createRecording, fromJson, scrub, toJson, type Recorded } from '../record.js';
import { nowPlayingDataOf, packNowPlayingData } from '../mrp/packed-info.js';
import { recordingShape, replay, ReplayMrp, type RecordingFile } from '../replay.js';
import { nothingPlaying } from '../mrp/playing.js';
import { MRPMessage, MessageType } from '../mrp/messages.js';
import { MrpRefused, MrpSession } from '../mrp/session.js';
import { FakeAirPlay, FakeCompanion, FakeHap } from './fake-box.js';
import type { OpackValue } from '../companion/opack.js';
import type { ProtocolMessage } from '../mrp/types.js';

const boxes: { stop(): Promise<void> }[] = [];
afterEach(async () => { for (const box of boxes.splice(0)) await box.stop(); });

const until = async (check: () => boolean): Promise<void> => {
  const end = Date.now() + 2000;
  while (!check()) {
    if (Date.now() > end) throw new Error('Timed out waiting');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
};

it('replays a scrubbed recording of the fake box to the same result', async () => {
  const hap = new FakeHap();
  const companion = await new FakeCompanion(hap).start();
  const airplay = await new FakeAirPlay(hap).start();
  boxes.push(companion, airplay);
  const endpoint = (port: number) => ({ address: '127.0.0.1', port, name: 'Living Room', model: 'AppleTV14,1' });
  const linkKeys = await (await pairCompanion(endpoint(companion.port))).finish('1234');
  const playerKeys = await (await pairAirPlay(endpoint(airplay.port))).finish('1234');
  airplay.nowPlaying = {
    playbackState: 1,
    playerPath: { client: { bundleIdentifier: 'com.example.player', displayName: 'Player' }, player: { identifier: 'MediaRemote-DefaultPlayer' } },
    playbackQueue: { location: 0, contentItems: [{ identifier: 'item-1', metadata: { title: 'A Secret Title', duration: 1200, mediaType: 2 } }] },
  };

  const { recorder, entries } = createRecording();
  const link = await connectCompanion(endpoint(companion.port), linkKeys, { recorder });
  const player = await connectPlayer(endpoint(airplay.port), playerKeys, { recorder });
  companion.event('_iMC', new Map([['_mcF', 0x103]]));
  airplay.push({ type: MessageType.SetState, '.setStateMessage': { ...airplay.nowPlaying, playbackState: 2 } });
  await until(() => link.controls === 0x103 && player.playing.state === 'paused');
  const live = { link: { power: link.power, volume: link.volume, controls: link.controls }, player: { power: player.power, playing: player.playing } };
  link.close();
  player.close();

  const scrubbed = scrub(entries);
  expect(JSON.stringify(scrubbed)).not.toContain('A Secret Title');
  expect(JSON.stringify(scrubbed)).not.toContain(linkKeys.clientId);
  // A box names its default player, not a person's: a replay needs it to find the player.
  expect(JSON.stringify(scrubbed)).toContain('MediaRemote-DefaultPlayer');
  const replayed = await replay(scrubbed);
  expect(replayed.link).toEqual(live.link);
  expect(replayed.player?.closed).toBeNull();
  expect(replayed.player?.playing).toMatchObject({ ...live.player.playing, title: expect.stringMatching(/^title-\d+$/), app: { id: 'com.example.player' } });
});

const dir = join(import.meta.dirname, 'recordings');
const files = readdirSync(dir).filter(name => name.endsWith('.json'));

describe('recordings of real boxes', () => {
  it('includes the Apple TV recordings', () => {
    expect(files).toEqual(expect.arrayContaining(['appletv6-2-youtube-paused.json', 'appletv14-1-netflix.json']));
  });

  it('keeps a HomePod in its group when it first reports power off after a leave request', async () => {
    const file = JSON.parse(readFileSync(join(dir, 'audioaccessory6-1-leave-playing.json'), 'utf8')) as RecordingFile;
    const entries = file.entries.filter(entry => entry.at <= 4_547);
    const result = await replay(entries, { name: 'Box', model: file.box.model });
    expect(result.player).toMatchObject({ power: 'off', group: 'groupUID-7' });
  });

  for (const name of files) {
    it(name, async () => {
      const file = JSON.parse(readFileSync(join(dir, name), 'utf8')) as RecordingFile;
      expect(await replay(file.entries, { name: 'Box', model: file.box.model }, file.snapshotAt)).toEqual(file.expected);
    });
  }
});

it('keeps distinct close reasons in the recording comparison', () => {
  const player = { power: 'off', playing: nothingPlaying, closed: 'sleep' } as const;
  expect(recordingShape({ player })).not.toEqual(recordingShape({ player: { ...player, closed: 'closed' } }));
});

it('shifts playback timestamps together while scrubbing recordings', () => {
  const startedAt = Date.UTC(2025, 0, 1);
  const syntheticStart = Date.UTC(2020, 0, 1);
  const seconds = (time: number) => (time - Date.UTC(2001, 0, 1)) / 1000;
  const message = {
    '.setStateMessage': {
      playbackStateTimestamp: seconds(startedAt - 1000),
      nowPlayingInfo: { timestamp: seconds(startedAt + 250) },
      playbackQueue: { contentItems: [{ metadata: { elapsedTimeTimestamp: seconds(startedAt - 500) } }] },
    },
  };
  const [entry] = scrub([{ at: 100, startedAt, channel: 'mrp', direction: 'in', message }]);
  expect(entry).toMatchObject({
    at: 100,
    startedAt: syntheticStart,
    message: { '.setStateMessage': {
      nowPlayingInfo: { timestamp: seconds(syntheticStart + 250) },
      playbackQueue: { contentItems: [{ metadata: { elapsedTimeTimestamp: seconds(syntheticStart - 500) } }] },
    } },
  });
  expect((entry!.message as typeof message)['.setStateMessage']).not.toHaveProperty('playbackStateTimestamp');
});

it.each([false, true])('replays a late volume reply with later volume push %s', async pushLevel => {
  const entries: Recorded[] = [];
  function add(direction: Recorded['direction'], message: ProtocolMessage) {
    entries.push({ channel: 'mrp', direction, at: entries.length, message: toJson(message) });
  }
  add('out', { type: MessageType.DeviceInfo });
  add('in', { type: MessageType.DeviceInfo, '.deviceInfoMessage': { deviceUID: 'speaker' } });
  add('in', { type: MessageType.SetNowPlayingClient, '.setNowPlayingClientMessage': { client: {} } });
  add('out', { type: MessageType.SetConnectionState });
  add('out', { type: MessageType.ClientUpdatesConfig });
  add('out', { type: MessageType.GetKeyboardSession });
  add('out', { type: MessageType.GetVolumeControlCapabilities });
  add('out', { type: MessageType.SendCommand });
  add('in', { type: MessageType.VolumeControlAvailability, '.volumeControlAvailabilityMessage': { volumeControlAvailable: true, volumeCapabilities: 2 } });
  add('out', { type: MessageType.GetVolume, identifier: 'recorded-query' });
  if (!pushLevel) add('out', { type: MessageType.SendCommand });
  add('in', { type: MessageType.GetVolumeResult, identifier: 'recorded-query', '.getVolumeResultMessage': { volume: 0.3 } });
  if (pushLevel) {
    add('out', { type: MessageType.SendCommand });
    add('in', { type: MessageType.VolumeDidChange, '.volumeDidChangeMessage': { outputDeviceUID: 'speaker', volume: 0.7 } });
  }
  expect((await replay(entries)).player).toMatchObject({ volume: pushLevel ? 70 : 30, closed: null });
});

it.each(['DeviceInfo', 'PlaybackQueueRequest'])('rejects an unmatched MRP %s request without waiting', async type => {
  vi.useFakeTimers();
  const session = new MrpSession(new ReplayMrp([]), { clientId: 'client', name: 'Replay' });
  try {
    const request = type === 'DeviceInfo'
      ? session.start()
      : session.request(MRPMessage.playbackQueueRequest(), MessageType.SetState);
    const result = request.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    const error = await result;
    expect(error).toBeInstanceOf(MrpRefused);
    expect(error).toHaveProperty('message', expect.stringContaining(`The recording has no MRP ${type} request`));
  } finally {
    session.close();
    vi.useRealTimers();
  }
});

it('replays power changes from checks after startup', async () => {
  const entries: Recorded[] = [];
  function send(identifier: string, id: number) {
    entries.push({
      channel: 'companion', direction: 'out', at: entries.length,
      message: toJson(new Map<OpackValue, OpackValue>([['_t', 2], ['_i', identifier], ['_x', id]])),
    });
  }
  function answer(id: number, state?: number) {
    entries.push({
      channel: 'companion', direction: 'in', at: entries.length,
      message: toJson(new Map<OpackValue, OpackValue>([['_t', 3], ['_x', id], ['_c', new Map(state === undefined ? [] : [['state', state]])]])),
    });
  }
  send('_systemInfo', 1);
  answer(1);
  send('TVRCSessionStart', 2);
  answer(2);
  send('FetchAttentionState', 3);
  answer(3, 3);
  send('FetchAttentionState', 4);
  send('_hidC', 5);
  answer(5);
  answer(4, 1);
  expect((await replay(entries)).link?.power).toBe('off');
});

it('limits repeated values in a single recording entry', () => {
  const bytes = Buffer.alloc(1024);
  expect(() => toJson([bytes, bytes], 2048)).toThrow(RangeError);
  expect(fromJson(toJson([bytes], 2048))).toEqual([bytes]);
});

it('scrubs display names across origins and players', () => {
  const message = {
    origin: { displayName: 'Personal origin name' },
    player: { displayName: 'Personal player name' },
  };
  const [entry] = scrub([{ at: 0, channel: 'mrp', direction: 'in', message }]);
  expect(entry?.message).toMatchObject({
    origin: { displayName: 'displayName-1' },
    player: { displayName: 'displayName-2' },
  });
});

it.each([
  [Buffer.from('private'), Buffer.alloc(7)],
  [Buffer.from([0xff, 0xd8, 0xff, 42]), Buffer.from([0xff, 0xd8, 0, 0])],
  [Buffer.from([0x89, 0x50, 0x4e, 0x47, 42]), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0])],
  [Buffer.from('RIFF1234WEBPdata'), Buffer.from('RIFF\0\0\0\0WEBP\0\0\0\0')],
])('keeps only recognized artwork signature bytes', (data, expected) => {
  const [entry] = scrub([{ at: 0, channel: 'mrp', direction: 'in', message: toJson({ artworkData: data }) }]);
  expect(fromJson(entry!.message)).toEqual({ artworkData: expected });
});

it('scrubs 64-bit numbers into numbers, keeping timestamps', () => {
  const [entry] = scrub([{ at: 0, channel: 'mrp', direction: 'in', message: { type: 4, timestamp: '817994562122', '.setStateMessage': { playbackQueue: { contentItems: [{ metadata: { iTunesStoreIdentifier: '1440857781', title: 'A Secret Title' } }] } } } }]);
  const message = entry!.message as { timestamp: string; '.setStateMessage': { playbackQueue: { contentItems: { metadata: { iTunesStoreIdentifier: string; title: string } }[] } } };
  expect(message.timestamp).toBe('817994562122');
  const { metadata } = message['.setStateMessage'].playbackQueue.contentItems[0]!;
  expect(metadata.iTunesStoreIdentifier).toMatch(/^\d+$/);
  expect(metadata.iTunesStoreIdentifier).not.toBe('1440857781');
  expect(metadata.title).toMatch(/^title-\d+$/);
});

it('scrubs an item\'s packed info down to its season, episode and a placeholder title', () => {
  const packed = packNowPlayingData({ season: 2, episode: 7, episodeTitle: 'A Secret Episode' }).toString('base64');
  const [entry] = scrub([{ at: 0, channel: 'mrp', direction: 'in', message: { nowPlayingInfoData: { $bytes: packed } } }]);
  const scrubbed = Buffer.from((entry!.message as { nowPlayingInfoData: { $bytes: string } }).nowPlayingInfoData.$bytes, 'base64');
  expect(scrubbed.toString('latin1')).not.toContain('Secret');
  expect(nowPlayingDataOf(scrubbed)).toEqual({ season: 2, episode: 7, episodeTitle: expect.stringMatching(/^episodeTitle-\d+$/) });
});

it('scrubs a 64-bit OPACK integer into another number', () => {
  const [entry] = scrub([{ at: 0, channel: 'companion', direction: 'in', message: toJson(new Map<OpackValue, OpackValue>([['_i', '_systemInfo'], ['_c', new Map<OpackValue, OpackValue>([['accountID', 12345678901234567890n]])]])) }]);
  const scrubbed = fromJson(entry!.message) as Map<string, Map<string, bigint>>;
  const id = scrubbed.get('_c')!.get('accountID');
  expect(typeof id).toBe('bigint');
  expect(id).not.toBe(12345678901234567890n);
});
