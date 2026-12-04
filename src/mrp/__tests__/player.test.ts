import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { PlaybackState } from '../../now-playing-info.js';
import { Refused } from '../../errors.js';
import { createRecording } from '../../record.js';
import type { PlayerState } from '../../types.js';
import { MRPMessage, MessageType, MRP_ERROR_NO_NOW_PLAYING_CLIENT } from '../messages.js';
import { TRACK_CHANGE_MS } from '../homepod-reports.js';
import { MrpPlayer } from '../player.js';
import { MrpSession, type MrpTransport } from '../session.js';
import type { ProtocolMessage } from '../types.js';

class TestTransport extends EventEmitter implements MrpTransport {
  readonly requests: ProtocolMessage[] = [];

  async send(bytes: Buffer): Promise<void> {
    this.requests.push(MRPMessage.decode(bytes));
  }

  push(message: ProtocolMessage): void {
    this.emit('message', MRPMessage.encode(message));
  }

  close(): void {}
}

function playerWithTransport(warn?: (message: string) => void, homePod = false) {
  const transport = new TestTransport();
  const session = new MrpSession(transport, { clientId: 'client', name: 'Test', logger: { warn } });
  return { player: new MrpPlayer(session, homePod), transport };
}

const playerPath = { client: { bundleIdentifier: 'com.example.player' }, player: { identifier: 'MediaRemote-DefaultPlayer' } };
const tvAppPath = { ...playerPath, client: { bundleIdentifier: 'com.apple.TVWatchList' } };

const volumeControl = (volumeControlAvailable: boolean): ProtocolMessage => ({
  type: MessageType.VolumeControlAvailability,
  '.volumeControlAvailabilityMessage': { volumeControlAvailable, volumeCapabilities: 2 },
});
const volumeReply = (request: ProtocolMessage, volume: number): ProtocolMessage => ({
  type: MessageType.GetVolumeResult,
  identifier: request.identifier,
  '.getVolumeResultMessage': { volume },
});
const volumeQueries = (transport: TestTransport): ProtocolMessage[] => transport.requests.filter(each => each.type === MessageType.GetVolume);
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

function sendTrack(transport: TestTransport, title: string, duration: number, elapsedTime: number, elapsedTimeTimestamp: number): void {
  transport.push({
    type: MessageType.SetState,
    '.setStateMessage': {
      playerPath,
      playbackState: PlaybackState.Playing,
      playbackQueue: { contentItems: [{ identifier: title, metadata: { title, duration, elapsedTime, elapsedTimeTimestamp } }] },
    },
  });
}

it('refuses to leave a session when the box reports no output ID', async () => {
  const { player, transport } = playerWithTransport();
  transport.push({ type: MessageType.DeviceInfo, '.deviceInfoMessage': { deviceUID: 'speaker', groupUID: 'session', isAirplayActive: true } });
  transport.push({ type: MessageType.DeviceInfo, '.deviceInfoMessage': { groupUID: 'session', isAirplayActive: true } });

  expect(player.group).toBe('session');
  const leave = player.leaveGroup();
  await expect(leave).rejects.toThrow(Refused);
  await expect(leave).rejects.toThrow('The box did not report a usable AirPlay output ID');
  expect(transport.requests).toEqual([]);
});

it('resolves a leave request on acknowledgment while a paused HomePod stays in the group', async () => {
  const { player, transport } = playerWithTransport(undefined, true);
  try {
    transport.push({ type: MessageType.DeviceInfo, '.deviceInfoMessage': { deviceUID: 'speaker', groupUID: 'session', isAirplayActive: true } });
    transport.push({ type: MessageType.SetState, '.setStateMessage': { playerPath, playbackState: PlaybackState.Paused } });
    expect(player.playing.state).toBe('paused');
    expect(player.group).toBe('session');

    const leave = player.leaveGroup();
    const [request] = transport.requests;
    expect(request?.type).toBe(MessageType.ModifyOutputContextRequest);
    transport.push({ type: 0, identifier: request!.identifier });

    await expect(Promise.race([leave, flush().then(() => 'pending')])).resolves.toBeUndefined();
    expect(player.group).toBe('session');
  } finally {
    player.close();
  }
});

it('records routing fields only on outgoing requests', async () => {
  const transport = new TestTransport();
  const { recorder, entries } = createRecording();
  const session = new MrpSession(transport, { clientId: 'client', name: 'Test', recorder });
  const bytes = MRPMessage.leaveOutputContext('speaker');
  await session.send(bytes);
  transport.emit('message', bytes);

  const envelope = { type: MessageType.ModifyOutputContextRequest, identifier: transport.requests[0]!.identifier };
  expect(entries.map(({ direction, message }) => ({ direction, message }))).toEqual([
    { direction: 'out', message: { ...envelope, '.modifyOutputContextRequestMessage': { type: 1, clusterAwareRemovingDevices: ['speaker'] } } },
    { direction: 'in', message: envelope },
  ]);
  session.close();
});

it('withholds a borrowed HomePod duration until the new item reports one', () => {
  const { player, transport } = playerWithTransport(undefined, true);
  try {
    sendTrack(transport, 'First', 180, 16, 1_000_000);
    sendTrack(transport, 'Second', 180, 16, 1_000_001);
    expect(player.playing.duration).toBeUndefined();
    transport.push({
      type: MessageType.UpdateContentItem,
      '.updateContentItemMessage': {
        playerPath,
        contentItems: [{ identifier: 'Second', metadata: { elapsedTime: 0, elapsedTimeTimestamp: 1_000_002 } }],
      },
    });
    expect(player.playing.position).toBe(0);
    expect(player.playing.duration).toBeUndefined();
    transport.push({
      type: MessageType.UpdateContentItem,
      '.updateContentItemMessage': {
        playerPath,
        contentItems: [{ identifier: 'Second', metadata: { duration: 180 } }],
      },
    });
    expect(player.playing.duration).toBe(180);
  } finally {
    player.close();
  }
});

it('publishes a deferred HomePod pause even when a change listener throws', () => {
  const appleEpoch = Date.UTC(2001, 0, 1);
  vi.useFakeTimers({ now: appleEpoch + 1_000_000 });
  const warn = vi.fn();
  const { player, transport } = playerWithTransport(warn, true);
  try {
    sendTrack(transport, 'First', 180, 16, 999);
    sendTrack(transport, 'Second', 200, 0, 1000);
    vi.advanceTimersByTime(1000);
    transport.push({
      type: MessageType.SetState,
      '.setStateMessage': { playerPath, playbackState: PlaybackState.Paused },
    });
    expect(player.playing.state).toBe('playing');
    player.on('change', () => { throw new Error('Do not propagate'); });
    vi.advanceTimersByTime(TRACK_CHANGE_MS - 1000);
    expect(player.playing).toMatchObject({ state: 'paused', position: 1 });
    expect(warn).toHaveBeenCalledWith('An MRP listener threw', { error: 'Error: Do not propagate' });
  } finally {
    player.close();
    vi.useRealTimers();
  }
});

it('keeps one volume query pending and ignores its reply after control goes away', async () => {
  const { player, transport } = playerWithTransport();
  try {
    transport.push({ type: MessageType.DeviceInfo, '.deviceInfoMessage': { deviceUID: 'speaker' } });
    transport.push(volumeControl(true));
    const [old] = volumeQueries(transport);

    transport.push(volumeControl(false));
    transport.push(volumeControl(true));
    transport.push({ type: MessageType.DeviceInfoUpdate, '.deviceInfoMessage': { clusterID: 'pair' } });
    transport.push({ type: MessageType.DeviceInfoUpdate, '.deviceInfoMessage': { deviceUID: 'speaker' } });
    expect(volumeQueries(transport)).toHaveLength(1);

    transport.push(volumeReply(old!, 0.3));
    await flush();
    expect(player.volume).toBeNull();
    const queries = volumeQueries(transport);
    expect(queries).toHaveLength(2);
    expect(queries[1]?.['.getVolumeMessage']?.outputDeviceUID).toBe('speaker');

    transport.push(volumeReply(queries[1]!, 0.6));
    await flush();
    expect(player.volume).toBe(60);
  } finally {
    player.close();
  }
});

it('waits for the new volume when the output changes during startup', async () => {
  const { player, transport } = playerWithTransport();
  try {
    const opening = player.start().then(() => player.volume);
    transport.push({ type: MessageType.DeviceInfo, '.deviceInfoMessage': { deviceUID: 'speaker' } });
    transport.push({ type: MessageType.SetNowPlayingClient, '.setNowPlayingClientMessage': { client: {} } });
    transport.push(volumeControl(true));
    await flush();
    const [old] = volumeQueries(transport);

    transport.push({ type: MessageType.DeviceInfoUpdate, '.deviceInfoMessage': { clusterID: 'pair' } });
    transport.push(volumeReply(old!, 0.3));
    await flush();
    const queries = volumeQueries(transport);
    expect(queries).toHaveLength(2);
    expect(queries[1]?.['.getVolumeMessage']?.outputDeviceUID).toBe('pair');

    transport.push(volumeReply(queries[1]!, 0.6));
    await expect(opening).resolves.toBe(60);
  } finally {
    player.close();
  }
});

it.each(['before', 'after'])('opens without a level when playback answers %s two stale volume replies', async order => {
  const { player, transport } = playerWithTransport();
  try {
    let changes = 0;
    player.on('change', () => changes++);
    const opening = player.start().then(() => player.volume);
    transport.push({ type: MessageType.DeviceInfo, '.deviceInfoMessage': { deviceUID: 'speaker' } });
    transport.push(volumeControl(true));
    await flush();
    const queue = transport.requests.find(each => each.type === MessageType.PlaybackQueueRequest)!;
    const queueReply = { identifier: queue.identifier, errorCode: MRP_ERROR_NO_NOW_PLAYING_CLIENT };
    if (order === 'before') {
      transport.push(queueReply);
      await flush();
    }

    // Each answer comes after the output changed again, so none is current.
    const outputs = ['pair', 'speaker'];
    for (const [round, output] of outputs.entries()) {
      transport.push({ type: MessageType.DeviceInfoUpdate, '.deviceInfoMessage': { clusterID: output } });
      transport.push(volumeReply(volumeQueries(transport)[round]!, 0.3));
      await flush();
    }
    if (order === 'after') transport.push(queueReply);
    await expect(Promise.race([opening, flush()])).resolves.toBeNull();

    const queries = volumeQueries(transport);
    expect(queries).toHaveLength(outputs.length + 1);
    changes = 0;
    transport.push(volumeReply(queries.at(-1)!, 0.6));
    await flush();
    expect(player.volume).toBe(60);
    expect(changes).toBe(1);
  } finally {
    player.close();
  }
});

it('keeps processing updates when a listener throws on a volume reply after startup', async () => {
  const warnings: string[] = [];
  const { player, transport } = playerWithTransport(message => warnings.push(message));
  try {
    const opening = player.start();
    transport.push({ type: MessageType.DeviceInfo, '.deviceInfoMessage': { deviceUID: 'speaker' } });
    transport.push({ type: MessageType.SetNowPlayingClient, '.setNowPlayingClientMessage': { client: {} } });
    await opening;

    player.once('change', () => { throw new Error('Listener failed'); });
    transport.push(volumeControl(true));
    transport.push(volumeReply(volumeQueries(transport)[0]!, 0.3));
    await flush();
    expect(player.volume).toBe(30);
    expect(warnings).toEqual(['An MRP listener threw']);

    const levels: (number | null)[] = [];
    player.on('change', () => levels.push(player.volume));
    transport.push({ type: MessageType.VolumeDidChange, '.volumeDidChangeMessage': { outputDeviceUID: 'speaker', volume: 0.7 } });
    expect(levels).toEqual([70]);
  } finally {
    player.close();
  }
});

it.each([
  { source: 'direct', state: { nowPlayingInfo: { title: 'An Episode', playbackRate: 1 } } },
  { source: 'queue', state: { playbackQueue: { contentItems: [{ identifier: 'item', metadata: { playbackRate: 1 } }] } } },
])('pauses the TV app when a pause report omits the $source rate', ({ state }) => {
  const { player, transport } = playerWithTransport();
  transport.push({
    type: MessageType.SetState,
    '.setStateMessage': { playerPath: tvAppPath, playbackState: PlaybackState.Playing, ...state },
  });
  expect(player.playing.state).toBe('playing');

  transport.push({
    type: MessageType.SetState,
    '.setStateMessage': { playerPath: tvAppPath, playbackState: PlaybackState.Paused },
  });
  expect(player.playing).toMatchObject({ state: 'paused', rate: 1 });

  transport.push({
    type: MessageType.SetState,
    '.setStateMessage': { playerPath: tvAppPath, nowPlayingInfo: { playbackRate: 0.5 } },
  });
  expect(player.playing.state).toBe('playing');
});

it('keeps the TV app playing where it repeats Paused after giving a rate', () => {
  const { player, transport } = playerWithTransport();
  transport.push({
    type: MessageType.SetState,
    '.setStateMessage': {
      playerPath: tvAppPath,
      playbackState: PlaybackState.Paused,
      playbackQueue: { contentItems: [{ identifier: 'item', metadata: { playbackRate: 1 } }] },
    },
  });
  expect(player.playing.state).toBe('playing');

  transport.push({
    type: MessageType.SetState,
    '.setStateMessage': { playerPath: tvAppPath, playbackState: PlaybackState.Paused },
  });
  expect(player.playing.state).toBe('playing');
});

it('emits a pause when the TV app updates the active item to rate 0', () => {
  const { player, transport } = playerWithTransport();
  const states: PlayerState[] = [];
  player.on('change', () => states.push(player.playing.state));
  transport.push({
    type: MessageType.SetState,
    '.setStateMessage': {
      playerPath: tvAppPath,
      playbackState: PlaybackState.Paused,
      playbackQueue: { contentItems: [{ identifier: 'item', metadata: { playbackRate: 1 } }] },
    },
  });
  transport.push({
    type: MessageType.UpdateContentItem,
    '.updateContentItemMessage': {
      playerPath: tvAppPath,
      contentItems: [{ identifier: 'item', metadata: { playbackRate: 0 } }],
    },
  });
  expect(states).toEqual(['playing', 'paused']);
});

it('matches concurrent artwork replies in reverse order without replacing metadata', async () => {
  const { player, transport } = playerWithTransport();
  const state = { playerPath, playbackState: 2, nowPlayingInfo: { title: 'First', elapsedTime: 42 } };
  transport.push({ type: MessageType.SetState, '.setStateMessage': state });
  const snapshot = player.playing;
  expect(snapshot).toMatchObject({ title: 'First', position: 42 });

  const pictures = Promise.all([player.picture(100), player.picture(200)]);
  for (const index of [1, 0]) {
    transport.push({
      type: MessageType.SetState,
      identifier: transport.requests[index]!.identifier,
      '.setStateMessage': {
        playerPath,
        playbackQueue: { contentItems: [{ artworkData: Buffer.from([0xff, 0xd8, index]) }] },
      },
    });
  }
  expect((await pictures).map(picture => picture?.data[2])).toEqual([0, 1]);
  expect(player.playing).toBe(snapshot);

  transport.push({ type: MessageType.SetState, '.setStateMessage': { ...state, nowPlayingInfo: { title: 'Second' } } });
  expect(player.playing.title).toBe('Second');
});

it('gives idle players separate snapshots', () => {
  const first = playerWithTransport().player;
  const second = playerWithTransport().player;
  expect(first.playing).not.toBe(second.playing);
});

it('returns no artwork when the box has no playing client', async () => {
  const { player, transport } = playerWithTransport();
  const picture = player.picture();
  transport.push({ identifier: transport.requests[0]!.identifier, errorCode: 35 });
  await expect(picture).resolves.toBeNull();
});

it('does not emit change when a deselected player reports metadata', () => {
  const { player, transport } = playerWithTransport();
  transport.push({
    type: MessageType.SetState,
    '.setStateMessage': { playerPath, nowPlayingInfo: { title: 'First' } },
  });
  transport.push({
    type: MessageType.SetNowPlayingPlayer,
    '.setNowPlayingPlayerMessage': { playerPath: { client: playerPath.client } },
  });
  expect(player.playing.title).toBe('');
  let changes = 0;
  player.on('change', () => changes++);
  transport.push({
    type: MessageType.SetState,
    '.setStateMessage': { playerPath, nowPlayingInfo: { title: 'Second' } },
  });
  expect(changes).toBe(0);
  expect(player.playing.title).toBe('');
});
