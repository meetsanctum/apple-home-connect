/** What the TV app's reported state and rate say plays, as the living room TV (tvOS 27) sent them. */
import { describe, expect, it } from 'vitest';
import { NowPlayingInfo, PlaybackState } from '../../now-playing-info.js';
import { playingOf } from '../playing.js';

const TV_APP = 'com.apple.TVWatchList';

const stateOf = (app: string, playbackState: PlaybackState, playbackRate?: number) =>
  playingOf(
    new NowPlayingInfo(
      { playbackState, playerPath: { client: { bundleIdentifier: app } } },
      playbackRate === undefined ? { title: 'An Episode' } : { title: 'An Episode', playbackRate },
    ),
  ).state;

describe('the TV app', () => {
  it('plays while it says Paused at rate 1, as it does while an item starts', () => {
    expect(stateOf(TV_APP, PlaybackState.Paused, 1)).toBe('playing');
  });

  it('plays while it says Paused at a fractional positive rate', () => {
    expect(stateOf(TV_APP, PlaybackState.Paused, 0.5)).toBe('playing');
  });

  it('is paused at rate 0, as after a pause, a seek while paused and on the home screen', () => {
    expect(stateOf(TV_APP, PlaybackState.Paused, 0)).toBe('paused');
    expect(stateOf(TV_APP, PlaybackState.Paused)).toBe('paused');
  });

  it('plays while it says Playing at rate 0, as it resumes', () => {
    expect(stateOf(TV_APP, PlaybackState.Playing, 0)).toBe('playing');
  });

  it('is paused where interrupted, whatever its rate', () => {
    expect(stateOf(TV_APP, PlaybackState.Interrupted, 1)).toBe('paused');
  });
});

describe('other apps', () => {
  it('are paused at Paused with rate 1, as in the background, and at Playing with rate 0', () => {
    expect(stateOf('com.example.player', PlaybackState.Paused, 1)).toBe('paused');
    expect(stateOf('com.example.player', PlaybackState.Playing, 0)).toBe('paused');
  });
});
