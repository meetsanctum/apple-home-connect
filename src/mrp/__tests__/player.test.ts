import { EventEmitter } from 'node:events';
import { expect, it } from 'vitest';
import { MRPMessage, MessageType } from '../messages.js';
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

function playerWithTransport() {
  const transport = new TestTransport();
  const session = new MrpSession(transport, { clientId: 'client', name: 'Test' });
  return { player: new MrpPlayer(session), transport };
}

const playerPath = { client: { bundleIdentifier: 'com.example.player' }, player: { identifier: 'MediaRemote-DefaultPlayer' } };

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
