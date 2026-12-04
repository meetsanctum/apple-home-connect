/**
 * What a HomePod's reports mean: the rules on their own, then two recordings of HomePods skipping,
 * pausing and playing again, replayed in the time they took.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HomePodReports, TRACK_CHANGE_MS } from '../mrp/homepod-reports.js';
import { MrpPlayer } from '../mrp/player.js';
import { MrpSession } from '../mrp/session.js';
import { ReplayMrp, type RecordingFile } from '../replay.js';
import { fromJson } from '../record.js';
import type { Playing } from '../types.js';
import type { ProtocolMessage } from '../mrp/types.js';

const now = Date.UTC(2026, 11, 4, 16, 0);
const app = { id: 'com.apple.tvairplayd', name: 'YouTube Music' };
const song = (title: string, fields: Partial<Playing> = {}): Playing =>
  ({ state: 'playing', app, title, artist: 'Artist', album: '', series: '', contentId: title, ...fields });

describe('a HomePod report', () => {
  it("leaves out the last item's length and place that a new one first says, until it says its own", () => {
    const reports = new HomePodReports();
    reports.read(song('Go Easy', { duration: 224.901, position: 10.4, positionAt: now - 40_000 }), now);
    const first = reports.read(song('Bad Dreams', { duration: 224.901, position: 16.7, positionAt: now - 1000 }), now);
    expect(first.playing).toMatchObject({ title: 'Bad Dreams', state: 'playing' });
    expect(first.playing).not.toHaveProperty('duration');
    expect(first.playing).not.toHaveProperty('position');
    expect(first.playing).not.toHaveProperty('positionAt');
    // The same report again changes nothing; its own times, a second later, are taken.
    expect(reports.read(song('Bad Dreams', { duration: 224.901, position: 16.7, positionAt: now - 1000 }), now + 500).playing)
      .not.toHaveProperty('duration');
    expect(reports.read(song('Bad Dreams', { duration: 153.441, position: 0, positionAt: now - 900 }), now + 1000).playing)
      .toMatchObject({ duration: 153.441, position: 0, positionAt: now - 900 });
  });

  it("takes the times of consecutive items with the same length once the new one says them again", () => {
    const reports = new HomePodReports();
    reports.read(song('First', { duration: 180, position: 0, positionAt: now - 1000 }), now);
    expect(reports.read(song('Second', { duration: 180, position: 0, positionAt: now }), now).playing).not.toHaveProperty('position');
    expect(reports.read(song('Second', { duration: 180, position: 0, positionAt: now + 400 }), now + 500).playing)
      .toMatchObject({ duration: 180, position: 0, positionAt: now + 400 });
  });

  it('keeps the times of a new item with a length of its own', () => {
    const reports = new HomePodReports();
    reports.read(song('First', { duration: 180, position: 60, positionAt: now - 1000 }), now);
    expect(reports.read(song('Second', { duration: 200, position: 0, positionAt: now }), now).playing)
      .toMatchObject({ duration: 200, position: 0, positionAt: now });
  });

  it('is paused where it was when the pause was heard, not where it last started', () => {
    const reports = new HomePodReports();
    const started = now - 20_000;
    reports.read(song('Go Easy', { duration: 200, position: 10, positionAt: started }), now - 15_000);
    const paused = reports.read(song('Go Easy', { duration: 200, position: 10, positionAt: started, state: 'paused' }), now);
    expect(paused.playing).toMatchObject({ state: 'paused', position: 30, positionAt: now });
    // Said again later, it stays where it paused.
    expect(reports.read(song('Go Easy', { duration: 200, position: 10, positionAt: started, state: 'paused' }), now + 5000).playing)
      .toMatchObject({ position: 30, positionAt: now });
  });

  it('is paused no further than its end', () => {
    const reports = new HomePodReports();
    reports.read(song('Go Easy', { duration: 200, position: 190, positionAt: now - 60_000 }), now - 59_000);
    expect(reports.read(song('Go Easy', { duration: 200, position: 190, positionAt: now - 60_000, state: 'paused' }), now).playing)
      .toMatchObject({ position: 200 });
  });

  it('takes a newer place the HomePod says while paused, as after a seek', () => {
    const reports = new HomePodReports();
    reports.read(song('Go Easy', { duration: 200, position: 10, positionAt: now - 20_000 }), now - 15_000);
    reports.read(song('Go Easy', { duration: 200, position: 10, positionAt: now - 20_000, state: 'paused' }), now);
    expect(reports.read(song('Go Easy', { duration: 200, position: 90, positionAt: now + 2000, state: 'paused' }), now + 2000).playing)
      .toMatchObject({ state: 'paused', position: 90, positionAt: now + 2000 });
  });

  it('plays on from where it paused until it says its new place', () => {
    const reports = new HomePodReports();
    const started = now - 20_000;
    reports.read(song('Go Easy', { duration: 200, position: 10, positionAt: started }), now - 15_000);
    reports.read(song('Go Easy', { duration: 200, position: 10, positionAt: started, state: 'paused' }), now);
    // Played again, it first says the place from before the pause.
    expect(reports.read(song('Go Easy', { duration: 200, position: 10, positionAt: started }), now + 10_000).playing)
      .toMatchObject({ state: 'playing', position: 30, positionAt: now + 10_000 });
    expect(reports.read(song('Go Easy', { duration: 200, position: 30.2, positionAt: now + 10_100 }), now + 10_500).playing)
      .toMatchObject({ state: 'playing', position: 30.2, positionAt: now + 10_100 });
  });

  it("goes on playing through a new item's short pause, and is paused once it lasts", () => {
    const reports = new HomePodReports();
    reports.read(song('Go Easy', { duration: 200, position: 10, positionAt: now - 5000 }), now - 1000);
    const pause = reports.read(song('Bad Dreams', { duration: 185, position: 0, positionAt: now, state: 'paused' }), now);
    expect(pause).toEqual({ playing: expect.objectContaining({ state: 'playing', title: 'Bad Dreams' }), recheckAt: now + TRACK_CHANGE_MS });
    expect(reports.read(song('Bad Dreams', { duration: 185, position: 0, positionAt: now, state: 'paused' }), now + TRACK_CHANGE_MS).playing.state)
      .toBe('paused');
  });

  it('is paused at once where it was paused as the new item came', () => {
    const reports = new HomePodReports();
    reports.read(song('Go Easy', { state: 'paused' }), now - 1000);
    expect(reports.read(song('Bad Dreams', { state: 'paused' }), now)).toEqual({ playing: expect.objectContaining({ state: 'paused' }) });
  });

  it('passes on a live stream, which has no place of its own, as it says it', () => {
    const reports = new HomePodReports();
    const station = (title: string, position: number): Playing => song(title, { live: true, position, positionAt: now - 150_000 + position * 1000 });
    expect(reports.read(station('Good By Now', 0), now).playing).toMatchObject({ live: true, position: 0 });
    expect(reports.read(station("If I Didn't Know You", 150), now + 1000).playing).toMatchObject({ live: true, position: 150 });
  });
});

/** Two recordings of a HomePod playing an album, skipped at 5 s and 15 s, paused at 25 s and played at 35 s. */
describe('HomePods skipping, pausing and playing again, in time', () => {
  afterEach(() => { vi.useRealTimers(); });

  const appleEpochMs = Date.UTC(2001, 0, 1);

  async function replayInTime(name: string) {
    const file = JSON.parse(readFileSync(join(import.meta.dirname, 'recordings', name), 'utf8')) as RecordingFile;
    // The recording's start on the HomePod's clock, from its report as it played again: that
    // report's timestamp is the moment it came.
    const last = [...file.entries].reverse().find(each => each.direction === 'in' && (fromJson(each.message) as ProtocolMessage)['.updateContentItemMessage'])!;
    const item = (fromJson(last.message) as ProtocolMessage)['.updateContentItemMessage']!.contentItems![0]!.metadata!;
    const start = Math.round(appleEpochMs + item.elapsedTimeTimestamp! * 1000 - last.at);
    vi.useFakeTimers({ now: start, toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const transport = new ReplayMrp(file.entries);
    const player = new MrpPlayer(new MrpSession(transport, { clientId: 'client', name: 'Replay' }), true);
    await player.start();
    const seen: { at: number; playing: Playing }[] = [{ at: Date.now() - start, playing: player.playing }];
    player.on('change', () => seen.push({ at: Date.now() - start, playing: player.playing }));
    await transport.finish(async at => { await vi.advanceTimersByTimeAsync(Math.max(0, start + at - Date.now())); });
    await vi.advanceTimersByTimeAsync(TRACK_CHANGE_MS);
    player.close();
    return seen;
  }

  it.each(['audioaccessory5-1-skips.json', 'audioaccessory11-1-skips.json'])('%s', async name => {
    const seen = await replayInTime(name);
    const titles = [...new Set(seen.map(each => each.playing.title))];
    expect(titles).toHaveLength(3);
    // Each item's length is its own: never the last item's.
    const lengths = new Map<string, Set<number>>();
    for (const { playing } of seen) {
      if (playing.duration === undefined) continue;
      lengths.set(playing.title, (lengths.get(playing.title) ?? new Set()).add(playing.duration));
    }
    expect([...lengths.values()].every(each => each.size === 1)).toBe(true);
    expect(new Set([...lengths.values()].map(each => [...each][0])).size).toBe(lengths.size);
    // Paused about 9 s into the third item, as it later said, not at its start.
    const paused = seen.find(each => each.playing.state === 'paused')!;
    expect(paused.at).toBeGreaterThan(25_000);
    expect(paused.playing.title).toBe(titles[2]);
    expect(paused.playing.position).toBeGreaterThan(7);
    expect(paused.playing.position).toBeLessThan(12);
    // Played again from there, never from its start.
    const after = seen.filter(each => each.at > paused.at);
    expect(after.at(-1)!.playing).toMatchObject({ state: 'playing', title: titles[2] });
    for (const { playing } of after) expect(playing.position).toBeGreaterThan(7);
  });
});
