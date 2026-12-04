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
 *
 * The HomePod's times are on its clock and when a report was heard is on this one: both keep
 * network time, so the two are compared as one.
 */
import type { Playing } from '../types.js';

/** How long after a new item a pause is taken as the item changing. */
export const TRACK_CHANGE_MS = 3000;

type Times = Pick<Playing, 'position' | 'positionAt' | 'duration'>;

const timesOf = ({ position, positionAt, duration }: Playing): Times => ({ position, positionAt, duration });

/** The item, for telling one from the next whatever its times say. */
function itemOf(playing: Playing): string {
  const app = playing.app?.id ?? '';
  if (playing.contentId) return JSON.stringify([app, 'content', playing.contentId]);
  if (playing.uniqueId) return JSON.stringify([app, 'unique', playing.uniqueId]);
  return JSON.stringify([app, playing.title, playing.artist, playing.series, playing.season, playing.episode]);
}

/** What one HomePod session reported, and what it means. */
export class HomePodReports {
  private current: {
    item: string;
    /** When it became the item, in ms since 1970. */
    since: number;
    /** Whether the item was selected during playback. */
    mayBeSkip: boolean;
    playing: boolean;
    pausedSince?: number;
    /** Its times as it last said them, and the first ones, where they were the last item's. */
    times: Times;
    borrowed: { times: Times; position: boolean; duration: boolean } | null;
  } | null = null;
  /** Where the item last was while playing, as it said. */
  private lastPlayed: { position: number; at: number } | null = null;
  /** Where it paused, and the newest position it had said then. */
  private paused: { at: number; position: number; sampleAt: number } | null = null;
  private resumedAt: number | null = null;

  /**
   * What the HomePod means by `said`, heard at `now`. `recheckAt` is when to read it again, as a
   * pause taken as the item changing becomes a pause. A partial update may carry a duration
   * from an earlier report, so the caller says whether this message included it.
   */
  read(said: Playing, now: number, reportedDuration = said.duration !== undefined): { playing: Playing; recheckAt?: number } {
    const item = itemOf(said);
    const times = timesOf(said);
    let playing = said;
    if (this.current?.item !== item) {
      const last = this.current?.times;
      this.current = {
        item,
        since: now,
        mayBeSkip: this.current?.playing ?? false,
        playing: this.current?.playing ?? false,
        times,
        borrowed: last?.duration !== undefined && times.duration === last.duration
          ? { times, position: true, duration: true } : null,
      };
      this.lastPlayed = null;
      this.paused = null;
      this.resumedAt = null;
    }
    const current = this.current;
    if (current.borrowed) {
      const borrowed = current.borrowed;
      const newPosition = times.position !== borrowed.times.position || times.positionAt !== borrowed.times.positionAt;
      if (newPosition) borrowed.position = false;
      if (times.duration !== borrowed.times.duration || (reportedDuration && !borrowed.position)) borrowed.duration = false;
      const visible = { ...said };
      if (borrowed.position) {
        delete visible.position;
        delete visible.positionAt;
      }
      if (borrowed.duration) delete visible.duration;
      playing = visible;
      if (!borrowed.position && !borrowed.duration) current.borrowed = null;
    }
    current.times = times;
    if (playing.state === 'playing') {
      current.playing = true;
      current.pausedSince = undefined;
      const paused = this.paused;
      if (paused && (playing.positionAt === undefined || playing.positionAt < paused.at || playing.positionAt <= paused.sampleAt)) {
        this.resumedAt ??= now;
        return { playing: { ...playing, position: paused.position, positionAt: this.resumedAt } };
      }
      this.paused = null;
      this.resumedAt = null;
      if (playing.position !== undefined && playing.positionAt !== undefined) {
        this.lastPlayed = { position: playing.position, at: playing.positionAt };
      }
      return { playing };
    }
    if (playing.state !== 'paused') {
      current.playing = false;
      current.pausedSince = undefined;
      this.paused = null;
      this.resumedAt = null;
      return { playing };
    }
    const changingUntil = current.since + TRACK_CHANGE_MS;
    if (current.mayBeSkip && now < changingUntil) {
      current.pausedSince ??= now;
      return { playing: { ...playing, state: 'playing' }, recheckAt: changingUntil };
    }
    const pausedAt = current.pausedSince ?? now;
    current.pausedSince = undefined;
    current.playing = false;
    const resumedAt = this.resumedAt;
    this.resumedAt = null;
    const lastPlayed = this.lastPlayed;
    if (!lastPlayed) return { playing };
    const sampleAt = this.paused?.sampleAt ?? lastPlayed.at;
    if (playing.position !== undefined && playing.positionAt !== undefined && playing.positionAt > sampleAt) {
      this.paused = { at: playing.positionAt, position: playing.position, sampleAt: playing.positionAt };
    } else if (!this.paused || resumedAt !== null) {
      const anchor = this.paused?.position ?? lastPlayed.position;
      const position = anchor + Math.max(0, pausedAt - (resumedAt ?? lastPlayed.at)) / 1000;
      this.paused = {
        at: pausedAt,
        sampleAt,
        position: playing.duration === undefined ? position : Math.min(position, playing.duration),
      };
    }
    return { playing: { ...playing, position: this.paused.position, positionAt: this.paused.at } };
  }
}
