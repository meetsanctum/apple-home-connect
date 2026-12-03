import { expect, it } from 'vitest';
import { PlayerState } from '../player-state.js';
import { MessageType } from '../messages.js';
import { MAX_CLIENTS, MAX_TEXT } from '../../limits.js';

const client = (bundleIdentifier: string) => ({ client: { bundleIdentifier }, player: { identifier: 'MediaRemote-DefaultPlayer' } });

it('keeps no more of a long title, name or id than MAX_TEXT', () => {
  const state = new PlayerState();
  const long = 'x'.repeat(MAX_TEXT * 4);
  state.update(MessageType.SetState, {
    playbackState: 1,
    displayName: long,
    playerPath: { client: { bundleIdentifier: 'com.example.player', displayName: long, processIdentifier: 7 }, player: { identifier: long } },
    playbackQueue: { location: 0, contentItems: [{ identifier: 'item', metadata: { title: long, albumName: long, seriesName: long } }] },
  });
  const info = state.snapshot();
  expect(info.title).toHaveLength(MAX_TEXT);
  expect(info.album).toHaveLength(MAX_TEXT);
  expect(info.seriesName).toHaveLength(MAX_TEXT);
  expect(info.appDisplayName).toHaveLength(MAX_TEXT);
  expect(info.playerIdentifier).toHaveLength(MAX_TEXT);
});

it('removing a client it never heard of keeps the others', () => {
  const state = new PlayerState();
  for (let i = 0; i < MAX_CLIENTS; i++) state.update(MessageType.SetState, { playbackState: 1, playerPath: client(`com.example.app${i}`) });
  state.update(MessageType.RemoveClient, { client: { bundleIdentifier: 'com.example.unknown' } });
  // The first client, the active one, and the second, the oldest of the rest, are both still there.
  state.update(MessageType.SetNowPlayingClient, { client: { bundleIdentifier: 'com.example.app1' } });
  expect(state.hasSnapshot).toBe(true);
});
