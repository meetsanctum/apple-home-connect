/** What a player's state says plays, in the library's terms. */
import { MediaSubType, MediaType, PlaybackState, type NowPlayingInfo } from '../now-playing-info.js';
import { nowPlayingDataOf, type NowPlayingData } from './packed-info.js';
import { episodeOf, seasonOf } from './numbers.js';
import type { Playing, PlayerState, Picture } from '../types.js';

/** MRP's timestamps count seconds from 2001, Apple's epoch. */
const appleEpochMs = Date.UTC(2001, 0, 1);

/**
 * The TV app, which reports Playing at rate 0 as it resumes or after a seek, and Paused at rate 1
 * while an item starts: for about 45 s where a trailer plays first. A pause there gives Paused at
 * rate 0 at once, and stays at rate 0 through seeks and the home screen.
 */
const TV_APP = 'com.apple.TVWatchList';

export const nothingPlaying: Playing = { state: 'unknown', app: null, title: '', artist: '', album: '', series: '' };

const stateOf = (state: PlaybackState): PlayerState =>
  state === PlaybackState.Playing ? 'playing'
    : state === PlaybackState.Paused || state === PlaybackState.Interrupted ? 'paused'
      : state === PlaybackState.Stopped ? 'stopped'
        : state === PlaybackState.Seeking ? 'seeking'
          : 'unknown';

function kindOf(info: NowPlayingInfo): Playing['kind'] {
  if (info.mediaType === MediaType.Video) return 'video';
  if (info.mediaType !== MediaType.Audio) return undefined;
  return info.mediaSubType === MediaSubType.Music ? 'music' : 'audio';
}

const finite = (value: number): number | undefined => (Number.isFinite(value) ? value : undefined);

// The player state keeps one copy of an item's packed info until the item changes, so each
// copy is read once.
const packed = new WeakMap<Uint8Array, NowPlayingData>();

function packedOf(info: NowPlayingInfo): NowPlayingData {
  const data = info.nowPlayingInfoData;
  if (!data) return {};
  let read = packed.get(data);
  if (!read) packed.set(data, (read = nowPlayingDataOf(data)));
  return read;
}

/** The TV app is playing if it reports Paused with a rate above 0, or gives that rate later. */
function tvAppState(info: NowPlayingInfo): PlayerState {
  const starting = info.reportedPlaybackState === PlaybackState.Paused && info.hasPlaybackRateSincePause && info.playbackRate > 0;
  return starting ? 'playing' : stateOf(info.reportedPlaybackState);
}

export function playingOf(info: NowPlayingInfo): Playing {
  // Other apps report Playing at rate 0 while paused, and Paused at rate 1 in the background.
  const state = info.appBundleIdentifier === TV_APP ? tvAppState(info) : stateOf(info.playbackState);
  // The TV app leaves MRP's season and episode empty, and packs them.
  const extra = packedOf(info);
  const at = info.hasElapsedTime && info.timestamp > 0 ? appleEpochMs + info.timestamp * 1000 : undefined;
  return {
    state,
    rate: info.hasPlaybackRate ? finite(info.playbackRate) : undefined,
    app: info.appBundleIdentifier ? { id: info.appBundleIdentifier, name: info.appDisplayName || info.appBundleIdentifier } : null,
    title: info.title.trim() ? info.title : (extra.episodeTitle ?? ''),
    artist: info.artist,
    album: info.album,
    series: info.seriesName,
    season: seasonOf(info.seasonNumber) ?? seasonOf(extra.season),
    episode: episodeOf(info.episodeNumber) ?? episodeOf(extra.episode),
    contentId: info.contentIdentifier || undefined,
    uniqueId: info.uniqueIdentifier,
    kind: kindOf(info),
    duration: info.hasDuration ? finite(info.duration) : undefined,
    position: info.hasElapsedTime ? finite(info.elapsedTime) : undefined,
    positionAt: at !== undefined && Number.isFinite(at) ? at : undefined,
    live: info.isAlwaysLive,
    artwork: info.artworkAvailable,
    artworkId: info.artworkIdentifier,
  };
}

/** A picture's type from its first bytes, or null where it's none of the three. */
export function pictureTypeOf(data: Uint8Array): Picture['type'] | null {
  if (data[0] === 0xff && data[1] === 0xd8) return 'image/jpeg';
  if (data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return 'image/png';
  const ascii = (at: number): string => String.fromCharCode(...data.subarray(at, at + 4));
  if (ascii(0) === 'RIFF' && ascii(8) === 'WEBP') return 'image/webp';
  return null;
}
