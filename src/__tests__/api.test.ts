/** The public calls end to end, against a fake box on localhost. */
import { afterEach, describe, expect, it } from 'vitest';
import { pairAirPlay, pairCompanion, connectCompanion, connectPlayer, type Keys } from '../index.js';
import { Closed, NotAllowed, PairingLost, ProtocolError, Refused, Sleeping, Unreachable, WrongCode } from '../errors.js';
import { createRecording } from '../record.js';
import { MessageType } from '../mrp/messages.js';
import { FakeAirPlay, FakeCompanion, FakeHap } from './fake-box.js';
import type { Link, Player } from '../types.js';

const open: { close(): void }[] = [];
const boxes: { stop(): Promise<void> }[] = [];
afterEach(async () => {
  for (const each of open.splice(0)) each.close();
  for (const box of boxes.splice(0)) await box.stop();
});

const companionBox = async (hap?: FakeHap) => {
  const box = await new FakeCompanion(hap).start();
  boxes.push(box);
  return box;
};
const airPlayBox = async (hap?: FakeHap) => {
  const box = await new FakeAirPlay(hap).start();
  boxes.push(box);
  return box;
};
const endpoint = (box: { port: number }) => ({ address: '127.0.0.1', port: box.port, name: 'Living Room', model: 'AppleTV14,1' });
const kept = <T extends { close(): void }>(each: T): T => { open.push(each); return each; };
const until = async (check: () => boolean, ms = 2000): Promise<void> => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('Timed out waiting');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
};

async function pairedCompanion(): Promise<{ box: FakeCompanion; keys: Keys<'companion'> }> {
  const box = await companionBox();
  const pairing = await pairCompanion(endpoint(box), { name: 'Test Remote' });
  return { box, keys: await pairing.finish('1234') };
}

async function pairedAirPlay(): Promise<{ box: FakeAirPlay; keys: Keys<'airplay'> }> {
  const box = await airPlayBox();
  const pairing = await pairAirPlay(endpoint(box));
  return { box, keys: await pairing.finish('1234') };
}

describe('pairCompanion', () => {
  it('pairs with the code on the screen, under the name given', async () => {
    const { box, keys } = await pairedCompanion();
    expect(keys.serverId).toBe(box.hap.serverId);
    expect(keys.serverLTPK).toBe(box.hap.publicKey.toString('hex'));
    expect(box.hap.names.get(keys.clientId)).toBe('Test Remote');
  });

  it('says a wrong code is wrong', async () => {
    const box = await companionBox();
    const pairing = await pairCompanion(endpoint(box));
    await expect(pairing.finish('0000')).rejects.toThrow(WrongCode);
  });

  it('says a box that won\'t pair has no room', async () => {
    const box = await companionBox();
    box.hap.setupError = 4;
    await expect(pairCompanion(endpoint(box))).rejects.toThrow(NotAllowed);
  });
});

describe('pairAirPlay', () => {
  it('pairs with the code on the screen', async () => {
    const { box, keys } = await pairedAirPlay();
    expect(box.hap.clients.has(keys.clientId)).toBe(true);
  });

  it('says where the box\'s access setting allows no pairing', async () => {
    const box = await airPlayBox();
    box.pinStartStatus = 470;
    await expect(pairAirPlay(endpoint(box))).rejects.toThrow(NotAllowed);
  });

  it('says a wrong code is wrong', async () => {
    const box = await airPlayBox();
    const pairing = await pairAirPlay(endpoint(box));
    await expect(pairing.finish('9999')).rejects.toThrow(WrongCode);
  });

  it('rejects a code submitted after cancellation', async () => {
    const box = await airPlayBox();
    const pairing = await pairAirPlay(endpoint(box));
    pairing.close();
    await expect(pairing.finish('1234')).rejects.toThrow(Closed);
  });
});

describe('connectCompanion', () => {
  it('introduces itself with an id of its own and reports power', async () => {
    const { box, keys } = await pairedCompanion();
    const link = kept(await connectCompanion(endpoint(box), keys));
    expect(link.power).toBe('on');
    const info = box.received.find(each => each.identifier === '_systemInfo')!.content;
    const id = info.get('_pubID');
    expect(id).toMatch(/^(?:[0-9A-F]{2}:){5}[0-9A-F]{2}$/);
    expect(info.get('_idsID')).toBe(keys.clientId);
    expect(box.received.some(each => each.identifier === '_interest')).toBe(true);
    link.close();

    const otherKeys = await (await pairCompanion(endpoint(box))).finish('1234');
    kept(await connectCompanion(endpoint(box), otherKeys));
    const advertised = () => box.received.filter(each => each.identifier === '_systemInfo').at(-1)!.content.get('_pubID');
    expect(advertised()).not.toBe(id);
    kept(await connectCompanion(endpoint(box), keys));
    expect(advertised()).toBe(id);
  });

  it('receives an encrypted event sent with the last pairing reply', async () => {
    const { box, keys } = await pairedCompanion();
    box.initialControls = 0x103;
    const link = kept(await connectCompanion(endpoint(box), keys));
    expect(link.controls).toBe(0x103);
    expect(link.power).toBe('on');
  });

  it('stays open when a change listener throws', async () => {
    const { box, keys } = await pairedCompanion();
    const link: Link = kept(await connectCompanion(endpoint(box), keys));
    let closed = false;
    link.on('close', () => { closed = true; });
    link.on('change', () => { throw new Error('a caller bug'); });
    box.event('SystemStatus', new Map([['state', 1]]));
    await until(() => link.power === 'off');
    box.event('_iMC', new Map([['_mcF', 0x101]]));
    await until(() => link.controls === 0x101);
    expect(closed).toBe(false);
  });

  it('follows power, volume steps and controls as the box reports them', async () => {
    const { box, keys } = await pairedCompanion();
    const link: Link = kept(await connectCompanion(endpoint(box), keys));
    let changes = 0;
    link.on('change', () => changes++);
    expect(link.volume).toBe('unknown');
    box.event('SystemStatus', new Map([['state', 1]]));
    await until(() => link.power === 'off');
    box.event('_iMC', new Map([['_mcF', 0x1 | 0x100]]));
    await until(() => link.controls === 0x101);
    expect(link.volume).toBe('available');
    box.event('_iMC', new Map([['_mcF', 0x2]]));
    await until(() => link.controls === 0x2);
    expect(link.volume).toBe('unavailable');
    expect(changes).toBe(3);
  });

  it('presses and releases the buttons', async () => {
    const { box, keys } = await pairedCompanion();
    const link = kept(await connectCompanion(endpoint(box), keys));
    await link.wake();
    await link.volumeDown();
    const presses = box.received.filter(each => each.identifier === '_hidC').map(each => [each.content.get('_hidC'), each.content.get('_hBtS')]);
    expect(presses).toEqual([[13, 1], [13, 2], [9, 1], [9, 2]]);
  });

  it('says a refused button is refused', async () => {
    const { box, keys } = await pairedCompanion();
    const link = kept(await connectCompanion(endpoint(box), keys));
    box.handlers.set('_hidC', () => ({ error: 'Not now' }));
    await expect(link.sleep()).rejects.toThrow(Refused);
  });

  it('says the pairing is lost where the box signed and then refused the keys', async () => {
    const { box, keys } = await pairedCompanion();
    box.hap.forget();
    await expect(connectCompanion(endpoint(box), keys)).rejects.toThrow(PairingLost);
  });

  it('says the pairing is lost where the box refused the keys before signing', async () => {
    const { box, keys } = await pairedCompanion();
    box.hap.refuseBeforeSigning = true;
    await expect(connectCompanion(endpoint(box), keys)).rejects.toThrow(PairingLost);
  });

  it('says the pairing is lost where another box answers at the address', async () => {
    const { keys } = await pairedCompanion();
    const other = await companionBox();
    other.hap.clients.set(keys.clientId, Buffer.from(keys.clientLTPK, 'hex'));
    await expect(connectCompanion(endpoint(other), keys)).rejects.toThrow(PairingLost);
  });

  it('closes when the box drops the connection, and not after close()', async () => {
    const { box, keys } = await pairedCompanion();
    const link = kept(await connectCompanion(endpoint(box), keys));
    let closes = 0;
    link.on('close', () => closes++);
    box.drop();
    await until(() => closes === 1);
    expect(link.closed).toBe(true);
    const second = await connectCompanion(endpoint(box), keys);
    second.on('close', () => closes++);
    expect(second.closed).toBe(false);
    second.close();
    expect(second.closed).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(closes).toBe(1);
  });

  it('opens with keys saved without their service, as before it was added', async () => {
    const { box, keys } = await pairedCompanion();
    const { service: _service, ...saved } = keys;
    const link = kept(await connectCompanion(endpoint(box), saved));
    expect(link.power).toBe('on');
  });

  it('rejects with Unreachable when the box drops the connection during TV Remote session startup', async () => {
    const { box, keys } = await pairedCompanion();
    box.handlers.set('TVRCSessionStart', () => {
      box.drop();
      return null;
    });
    await expect(connectCompanion(endpoint(box), keys)).rejects.toThrow(Unreachable);
  });

  it('records the session where a recorder is given', async () => {
    const { box, keys } = await pairedCompanion();
    const { recorder, entries } = createRecording();
    kept(await connectCompanion(endpoint(box), keys, { recorder }));
    expect(entries[0]).toMatchObject({ channel: 'companion', direction: 'out' });
    expect(entries.some(each => each.direction === 'in')).toBe(true);
  });
});

const playing = (title: string, state = 1) => ({
  playbackState: state,
  playerPath: { client: { bundleIdentifier: 'com.example.player', displayName: 'Player' }, player: { identifier: 'MediaRemote-DefaultPlayer' } },
  playbackQueue: { location: 0, contentItems: [{ identifier: 'item-1', metadata: { title, duration: 300, artworkAvailable: true, artworkIdentifier: 'art-1' } }] },
  supportedCommands: { supportedCommands: [{ command: 1, enabled: true }, { command: 2, enabled: true }, { command: 45, enabled: false }] },
});

describe('connectPlayer', () => {
  it('opens with what plays', async () => {
    const { box, keys } = await pairedAirPlay();
    box.nowPlaying = playing('First');
    const player: Player = kept(await connectPlayer(endpoint(box), keys));
    expect(player.playing).toMatchObject({ state: 'playing', title: 'First', app: { id: 'com.example.player', name: 'Player' }, duration: 300, artwork: true, artworkId: 'art-1' });
    expect(player.power).toBe('on');
    expect(player.can('pause')).toBe('yes');
    expect(player.can('seek')).toBe('no');
    expect(player.can('next')).toBe('no');
    const reply = await box.firstEventAnswer;
    expect(reply?.startLine).toBe('RTSP/1.0 200 OK');
    expect(reply?.headers.cseq).toBe('7');
    const sequence = 0x123456789abcdef0n;
    box.sync(sequence);
    await until(() => box.dataReplies.includes(sequence));
  });

  it('opens with nothing playing where no app plays', async () => {
    const { box, keys } = await pairedAirPlay();
    const player = kept(await connectPlayer(endpoint(box), keys));
    expect(player.playing).toEqual({ state: 'unknown', app: null, title: '', artist: '', album: '', series: '' });
    await expect(player.picture()).resolves.toBeNull();
  });

  it('follows what the box pushes', async () => {
    const { box, keys } = await pairedAirPlay();
    box.nowPlaying = playing('First');
    const player = kept(await connectPlayer(endpoint(box), keys));
    box.push({ type: MessageType.SetState, '.setStateMessage': playing('Second', 2) });
    await until(() => player.playing.title === 'Second');
    // An Apple TV's reports pass as they are: a new item paused at once, with the last one's length.
    expect(player.playing).toMatchObject({ state: 'paused', duration: 300 });
    box.push({ type: MessageType.DeviceInfoUpdate, '.deviceInfoMessage': { logicalDeviceCount: 0 } });
    await until(() => player.power === 'off');
  });

  it('sends commands, and says where the box refuses one', async () => {
    const { box, keys } = await pairedAirPlay();
    box.nowPlaying = playing('First');
    const player = kept(await connectPlayer(endpoint(box), keys));
    await player.send('seek', 42);
    const command = box.received.find(each => each.type === MessageType.SendCommand)!;
    expect(command['.sendCommandMessage']).toEqual({ command: 45, options: { playbackPosition: 42 } });
    box.handlers.set(MessageType.SendCommand, () => [{ type: MessageType.SendCommandResult, '.sendCommandResultMessage': { sendError: 2 } }]);
    await expect(player.send('pause')).rejects.toThrow(Refused);
  });

  it('says the AirPlay session it plays in, and leaves it', async () => {
    const { box, keys } = await pairedAirPlay();
    box.nowPlaying = playing('First');
    box.airplayGroup = 'session-1';
    const player = kept(await connectPlayer(endpoint(box), keys));
    expect(player.group).toBe('session-1');
    const groups: (string | null)[] = [];
    player.on('change', () => groups.push(player.group));
    await player.leaveGroup();
    const request = box.received.find(each => each.type === MessageType.ModifyOutputContextRequest)!;
    expect(request['.modifyOutputContextRequestMessage']).toEqual({ type: 1, clusterAwareRemovingDevices: [box.outputId] });
    await until(() => player.group === null);
    expect(groups).toEqual([null]);
    await expect(player.leaveGroup()).rejects.toThrow(Refused);
    expect(box.received.filter(each => each.type === MessageType.ModifyOutputContextRequest)).toHaveLength(1);
  });

  it('says where the box refuses to leave its AirPlay session', async () => {
    const { box, keys } = await pairedAirPlay();
    box.airplayGroup = 'session-1';
    const player = kept(await connectPlayer(endpoint(box), keys));
    box.handlers.set(MessageType.ModifyOutputContextRequest, () => [{ errorCode: 25 }]);
    const leave = player.leaveGroup();
    await expect(leave).rejects.toThrow(Refused);
    await expect(leave).rejects.toThrow(/refused to leave its AirPlay session: error 25/);
    expect(player.group).toBe('session-1');
  });

  it('says where the box takes no notice of a request to leave', async () => {
    const { box, keys } = await pairedAirPlay();
    box.airplayGroup = 'session-1';
    const player = kept(await connectPlayer(endpoint(box), keys));
    box.handlers.set(MessageType.ModifyOutputContextRequest, () => []);
    await expect(player.leaveGroup()).rejects.toThrow(Unreachable);
    expect(player.closed).toBe(false);
    expect(player.group).toBe('session-1');
  }, 10_000);

  it('plays in no AirPlay session where the box names none', async () => {
    const { box, keys } = await pairedAirPlay();
    const player = kept(await connectPlayer(endpoint(box), keys));
    expect(player.group).toBeNull();
    await expect(player.leaveGroup()).rejects.toThrow(Refused);
  });

  it('fetches the picture, and only a picture', async () => {
    const { box, keys } = await pairedAirPlay();
    box.nowPlaying = playing('First');
    const player = kept(await connectPlayer(endpoint(box), keys));
    expect(await player.picture()).toBeNull();
    box.artwork = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(100)]);
    const picture = await player.picture(300);
    expect(picture?.type).toBe('image/jpeg');
    expect(picture?.data.byteLength).toBe(103);
    // Its bytes are its own, not a view into the whole reply.
    expect(picture?.data.buffer.byteLength).toBe(103);
    const request = box.received.filter(each => each.type === MessageType.PlaybackQueueRequest).at(-1)!;
    expect(request['.playbackQueueRequestMessage']).toMatchObject({ artworkWidth: 300, artworkHeight: 300 });
    box.artwork = Buffer.from('<html>not a picture</html>');
    expect(await player.picture()).toBeNull();
  });

  it.each(['control', 'event', 'data'] as const)('ends pending commands once when the %s socket drops', async channel => {
    const { box, keys } = await pairedAirPlay();
    const player = kept(await connectPlayer(endpoint(box), keys));
    const closes: string[] = [];
    player.on('close', reason => closes.push(reason));
    box.handlers.set(MessageType.SendCommand, () => []);
    let rejected = false;
    const pending = expect(player.send('pause')).rejects.toThrow(Unreachable).then(() => { rejected = true; });
    await until(() => box.received.some(each => each.type === MessageType.SendCommand));
    box.drop(channel);
    await until(() => rejected && closes.length > 0 && Object.values(box.socketGroups).every(sockets => sockets.size === 0));
    await pending;
    expect(closes).toEqual(['closed']);
  });

  it.each([false, true])('rejects RECORD status 454 with a stale reply present (%s)', async stale => {
    const { box, keys } = await pairedAirPlay();
    box.staleRecordReply = stale;
    box.recordStatus = 454;
    await expect(connectPlayer(endpoint(box), keys)).rejects.toThrow(/RTSP RECORD \(status 454\)/);
    expect(box.controlRequests).toEqual(['SETUP', 'RECORD']);
  });

  it('closes the player after a failed feedback response', async () => {
    const { box, keys } = await pairedAirPlay();
    box.feedbackStatus = 454;
    const player = kept(await connectPlayer(endpoint(box), keys));
    const closed = new Promise(resolve => player.on('close', resolve));
    await expect(closed).resolves.toBe('closed');
  });

  it('closes with "sleep" when the box goes to sleep', async () => {
    const { box, keys } = await pairedAirPlay();
    const player = kept(await connectPlayer(endpoint(box), keys));
    const reasons: string[] = [];
    player.on('close', reason => reasons.push(reason));
    expect(player.closed).toBe(false);
    box.push({ type: MessageType.SetConnectionState, '.setConnectionStateMessage': { state: 3 } });
    await until(() => reasons.length === 1);
    expect(reasons).toEqual(['sleep']);
    expect(player.closed).toBe(true);
  });

  it('says it closed once closed on this side', async () => {
    const { box, keys } = await pairedAirPlay();
    const player = await connectPlayer(endpoint(box), keys);
    player.close();
    expect(player.closed).toBe(true);
  });

  it('says the box slept where it went to sleep while the player opened', async () => {
    const { box, keys } = await pairedAirPlay();
    box.handlers.set(MessageType.DeviceInfo, () => [
      { type: MessageType.DeviceInfo, '.deviceInfoMessage': { logicalDeviceCount: 0 } },
      { type: MessageType.SetConnectionState, '.setConnectionStateMessage': { state: 3 } },
    ]);
    await expect(connectPlayer(endpoint(box), keys)).rejects.toThrow(Sleeping);
  });

  it('says the pairing is lost where the box signed and then refused the keys', async () => {
    const { box, keys } = await pairedAirPlay();
    box.hap.forget();
    await expect(connectPlayer(endpoint(box), keys)).rejects.toThrow(PairingLost);
  });

  it('says the pairing is lost where the box refused the keys before signing', async () => {
    const { box, keys } = await pairedAirPlay();
    box.hap.refuseBeforeSigning = true;
    await expect(connectPlayer(endpoint(box), keys)).rejects.toThrow(PairingLost);
  });

  it('refuses a data port outside the box range', async () => {
    const { box, keys } = await pairedAirPlay();
    box.dataPort = 22;
    await expect(connectPlayer(endpoint(box), keys)).rejects.toThrow(ProtocolError);
  });

  it('refuses an event port of 0', async () => {
    const { box, keys } = await pairedAirPlay();
    box.eventPort = 0;
    await expect(connectPlayer(endpoint(box), keys)).rejects.toThrow(ProtocolError);
  });

  it('records both directions where a recorder is given', async () => {
    const { box, keys } = await pairedAirPlay();
    const { recorder, entries } = createRecording();
    kept(await connectPlayer(endpoint(box), keys, { recorder }));
    expect(entries.filter(each => each.channel === 'mrp' && each.direction === 'out').length).toBeGreaterThanOrEqual(5);
    expect(entries.some(each => each.direction === 'in')).toBe(true);
  });
});

it('refuses keys that aren\'t keys before connecting', async () => {
  await expect(connectCompanion({ address: '127.0.0.1', port: 1, name: 'x', model: 'y' }, { service: 'companion', clientId: 'a', clientLTSK: 'zz', clientLTPK: '', serverLTPK: '', serverId: 'b' }))
    .rejects.toThrow(TypeError);
  await expect(pairCompanion({ address: '', port: 1 })).rejects.toThrow(TypeError);
});

