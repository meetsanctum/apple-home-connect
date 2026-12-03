/**
 * Replays: a session recorded from the fake box, scrubbed, gives the same result fed back through
 * the library; and every recording of a real box under recordings/ gives what it gave when it
 * was made.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { connectCompanion, connectPlayer, pairAirPlay, pairCompanion } from '../index.js';
import { createRecording, scrub } from '../record.js';
import { replay, type RecordingFile } from '../replay.js';
import { MessageType } from '../mrp/messages.js';
import { FakeAirPlay, FakeCompanion, FakeHap } from './fake-box.js';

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
  const replayed = await replay(scrubbed);
  expect(replayed.link).toEqual(live.link);
  expect(replayed.player?.closed).toBeNull();
  expect(replayed.player?.playing).toMatchObject({ ...live.player.playing, title: expect.stringMatching(/^title-\d+$/), app: { id: 'com.example.player' } });
});

const dir = join(import.meta.dirname, 'recordings');
const files = (() => { try { return readdirSync(dir).filter(name => name.endsWith('.json')); } catch { return []; } })();

describe.skipIf(files.length === 0)('recordings of real boxes', () => {
  for (const name of files) {
    it(name, async () => {
      const file = JSON.parse(readFileSync(join(dir, name), 'utf8')) as RecordingFile;
      expect(await replay(file.entries, { name: 'Box', model: file.box.model })).toEqual(file.expected);
    });
  }
});
