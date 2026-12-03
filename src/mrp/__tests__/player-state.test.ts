import { describe, expect, it } from 'vitest';
import { PlayerState } from '../player-state.js';
import { playingOf } from '../playing.js';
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

describe('a live radio station, as a HomePod mini says it', () => {
  // The station's item has no length, and its elapsed time counts the stream across its songs.
  const station = { title: 'A Song', trackArtistName: 'A Band', mediaType: 1, isAlwaysLive: true, playbackRate: 1, elapsedTime: 127.1 };
  const path = { client: { bundleIdentifier: 'com.apple.Music', displayName: 'Music' }, player: { identifier: 'MediaRemote-DefaultPlayer' } };
  const queue = (metadata: Record<string, unknown>, identifier = 'station::STREAM') =>
    ({ playerPath: path, playbackState: 1, playbackQueue: { location: 0, contentItems: [{ identifier, metadata }] } });
  const playing = (state: PlayerState) => playingOf(state.snapshot());
  const withStation = (): PlayerState => {
    const state = new PlayerState();
    state.update(MessageType.SetState, queue(station));
    return state;
  };

  it('says the item is live', () => {
    expect(playing(withStation())).toMatchObject({ title: 'A Song', live: true, position: 127.1 });
  });

  it('says so where the flag comes without a queue', () => {
    const state = new PlayerState();
    state.update(MessageType.SetState, { playerPath: path, playbackState: 1, nowPlayingInfo: { title: 'A Song', isAlwaysLive: true } });
    expect(playing(state).live).toBe(true);
  });

  it('keeps the flag where the same item comes again without it, as with its picture', () => {
    const state = withStation();
    state.update(MessageType.SetState, queue({ title: 'A Song', elapsedTime: 128 }));
    expect(playing(state).live).toBe(true);
    state.update(MessageType.SetState, { playerPath: path, nowPlayingInfo: { isAlwaysLive: false } });
    state.update(MessageType.SetState, queue({ title: 'A Song', elapsedTime: 128 }));
    expect(playing(state).live).toBe(false);
    state.update(MessageType.SetState, queue({ title: 'A Song', isAlwaysLive: true }));
    expect(playing(state).live).toBe(true);
  });

  it('drops the flag for another item', () => {
    const state = withStation();
    state.update(MessageType.SetState, queue({ title: 'Album Song', duration: 190, elapsedTime: 5 }, 'song'));
    expect(playing(state)).toMatchObject({ title: 'Album Song', duration: 190, position: 5 });
    expect(playing(state).live).toBeUndefined();
  });

  it('drops the flag where a song with an id follows a station that named none', () => {
    const state = new PlayerState();
    state.update(MessageType.SetState, { playerPath: path, playbackState: 1, nowPlayingInfo: { title: 'A Song', isAlwaysLive: true } });
    state.update(MessageType.SetState, { playerPath: path, nowPlayingInfo: { title: 'Album Song', duration: 190, elapsedTime: 5, uniqueIdentifier: 123 } });
    expect(playing(state).live).toBeUndefined();
    expect(playing(state)).toMatchObject({ title: 'Album Song', duration: 190, position: 5 });
  });

  it('drops the direct flag when the same song arrives on demand with an id and length', () => {
    const state = new PlayerState();
    state.update(MessageType.SetState, { playerPath: path, nowPlayingInfo: { title: 'A Song', isAlwaysLive: true } });
    state.update(MessageType.SetState, { playerPath: path, nowPlayingInfo: { title: 'A Song', duration: 190, uniqueIdentifier: 123 } });
    expect(playing(state).live).toBeUndefined();
    expect(playing(state).duration).toBe(190);
  });

  it('drops the old queue flag when a new song is announced directly', () => {
    const state = withStation();
    state.update(MessageType.SetState, { playerPath: path, nowPlayingInfo: { title: 'Album Song', uniqueIdentifier: 123 } });
    expect(playing(state)).toMatchObject({ title: 'Album Song' });
    expect(playing(state).live).toBeUndefined();
  });

  it('takes the latest flag, direct or from an item update', () => {
    const state = withStation();
    state.update(MessageType.SetState, { playerPath: path, nowPlayingInfo: { isAlwaysLive: false, elapsedTime: 5, duration: 190 } });
    expect(playing(state).live).toBe(false);
    state.update(MessageType.UpdateContentItem, { playerPath: path, contentItems: [{ identifier: 'station::STREAM', metadata: { elapsedTime: 10 } }] });
    expect(playing(state).live).toBe(false);
    state.update(MessageType.UpdateContentItem, { playerPath: path, contentItems: [{ identifier: 'station::STREAM', metadata: { isAlwaysLive: true } }] });
    expect(playing(state).live).toBe(true);
    state.update(MessageType.UpdateContentItem, { playerPath: path, contentItems: [{ identifier: 'station::STREAM', metadata: { isAlwaysLive: false } }] });
    expect(playing(state)).toMatchObject({ live: false, position: 10 });
  });
});
