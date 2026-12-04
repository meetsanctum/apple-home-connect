/**
 * What a HomePod's player reports, as the HomePod means it. Three of its reports say something
 * other than what plays:
 *
 * - A new item first comes with the last item's length, and a position that belongs to neither:
 *   its own times follow about a second later. Until they do, it has none.
 * - Paused brings no new position: the last one is from when the item last started playing.
 *   Where it was is counted on from that to when the pause was heard, until the HomePod says a
 *   newer one. Played again, it may first repeat the old one: it goes on from where it paused.
 * - Skipping while it plays can pass through a short Paused before the next item plays: a pause
 *   within a few seconds of a new item, while it was playing, is taken as playing until then.
 */
import type { Playing } from '../types.js';

/** How long after a new item a pause is taken as the item changing. */
export const TRACK_CHANGE_MS = 3000;

type Times = Pick<Playing, 'position' | 'positionAt' | 'duration'>;

const timesOf = ({ position, positionAt, duration }: Playing): Times => ({ position, positionAt, duration });
const sameTimes = (a: Times, b: Times): boolean =>
  a.position === b.position && a.positionAt === b.positionAt && a.duration === b.duration;

/** The item, for telling one from the next whatever its times say. */
function itemOf(playing: Playing): string {
  const app = playing.app?.id ?? '';
  if (playing.contentId) return JSON.stringify([app, 'content', playing.contentId]);
  if (playing.uniqueId) return JSON.stringify([app, 'unique', playing.uniqueId]);
  return JSON.stringify([app, playing.title, playing.artist, playing.series, playing.season, playing.episode]);
}

function withoutTimes(playing: Playing): Playing {
  const { position: _position, positionAt: _positionAt, duration: _duration, ...rest } = playing;
  return rest;
}

/** What one HomePod session reported, and what it means. */
export class HomePodReports {
  private current: {
    item: string;
    /** When it became the item, in ms since 1970. */
    since: number;
    /** Whether it was playing when it became the item, and since. */
    playing: boolean;
    /** Its times as it last said them, and the first ones, where they were the last item's. */
    times: Times | null;
    borrowed: Times | null;
  } | null = null;
  /** Where the item last was while playing, as it said. */
  private lastPlayed: { item: string; position: number; at: number } | null = null;
  /** Where it paused, and the newest position it had said then. */
  private paused: { item: string; at: number; position: number; sampleAt: number } | null = null;
  private resumedAt: number | null = null;

  /**
   * What the HomePod means by `said`, heard at `now`. `recheckAt` is when to read it again, as a
   * pause taken as the item changing becomes a pause.
   */
  read(said: Playing, now: number): { playing: Playing; recheckAt?: number } {
    const item = itemOf(said);
    const times = timesOf(said);
    let playing = said;
    if (this.current?.item !== item) {
      const last = this.current?.times;
      this.current = {
        item,
        since: now,
        playing: this.current?.playing ?? false,
        times,
        borrowed: last?.duration !== undefined && times.duration === last.duration ? times : null,
      };
    } else {
      this.current.times = times;
    }
    const current = this.current;
    if (current.borrowed) {
      if (sameTimes(times, current.borrowed)) playing = withoutTimes(said);
      else current.borrowed = null;
    }
    if (playing.state === 'playing') {
      current.playing = true;
      const stale = this.paused?.item === item && (playing.positionAt === undefined || playing.positionAt < this.paused.at);
      if (this.paused && stale) {
        this.resumedAt ??= now;
        return { playing: { ...playing, position: this.paused.position, positionAt: this.resumedAt } };
      }
      this.paused = null;
      this.resumedAt = null;
      if (playing.position !== undefined && playing.positionAt !== undefined) {
        this.lastPlayed = { item, position: playing.position, at: playing.positionAt };
      }
      return { playing };
    }
    this.resumedAt = null;
    if (playing.state !== 'paused') {
      current.playing = false;
      this.paused = null;
      return { playing };
    }
    const changingUntil = current.since + TRACK_CHANGE_MS;
    if (current.playing && now < changingUntil) return { playing: { ...playing, state: 'playing' }, recheckAt: changingUntil };
    current.playing = false;
    const lastPlayed = this.lastPlayed;
    if (lastPlayed?.item !== item) return { playing };
    const sampleAt = this.paused?.item === item ? this.paused.sampleAt : lastPlayed.at;
    if (playing.position !== undefined && playing.positionAt !== undefined && playing.positionAt > sampleAt) {
      this.paused = { item, at: playing.positionAt, position: playing.position, sampleAt: playing.positionAt };
    } else if (this.paused?.item !== item) {
      const position = lastPlayed.position + Math.max(0, now - lastPlayed.at) / 1000;
      this.paused = {
        item,
        at: now,
        sampleAt,
        position: playing.duration === undefined ? position : Math.min(position, playing.duration),
      };
    }
    return { playing: { ...playing, position: this.paused.position, positionAt: this.paused.at } };
  }
}
