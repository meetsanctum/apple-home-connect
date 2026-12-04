/**
 * What a HomePod's reports mean: the rules on their own, then two recordings of HomePods skipping,
 * pausing and playing again, replayed in the time they took.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HomePodReports, TRACK_CHANGE_MS } from '../mrp/homepod-reports.js';
import { MrpPlayer } from '../mrp/player.js';
import { MrpSession } from '../mrp/session.js';
import { replay, ReplayClock, ReplayMrp, type RecordingFile } from '../replay.js';
import { fromJson, mrpStart } from '../record.js';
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

  it('keeps a borrowed position hidden when only the duration changes', () => {
    const reports = new HomePodReports();
    const first = { duration: 180, position: 12, positionAt: now };
    reports.read(song('First', first), now);
    reports.read(song('Second', first), now + 1000);
    const second = reports.read(song('Second', { ...first, duration: 100 }), now + 2000).playing;
    expect(second.duration).toBe(100);
    expect(second).not.toHaveProperty('position');
    expect(second).not.toHaveProperty('positionAt');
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

  it('advances from an estimated resume when the same sample is still present at the next pause', () => {
    const reports = new HomePodReports();
    const sample = { duration: 200, position: 0, positionAt: now - 20_000 };
    const playing = song('Go Easy', sample);
    const paused = { ...playing, state: 'paused' } as const;
    reports.read(playing, now - 20_000);
    expect(reports.read(paused, now).playing.position).toBe(20);
    expect(reports.read(playing, now + 10_000).playing).toMatchObject({ position: 20, positionAt: now + 10_000 });
    expect(reports.read(paused, now + 12_000).playing).toMatchObject({ position: 22, positionAt: now + 12_000 });
  });

  it('starts at the paused seek position when resume repeats the seek timestamp', () => {
    const reports = new HomePodReports();
    reports.read(song('Go Easy', { duration: 200, position: 10, positionAt: now - 20_000 }), now - 20_000);
    const seek = { duration: 200, position: 90, positionAt: now };
    reports.read(song('Go Easy', { ...seek, state: 'paused' }), now);
    expect(reports.read(song('Go Easy', seek), now + 15_000).playing)
      .toMatchObject({ state: 'playing', position: 90, positionAt: now + 15_000 });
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
    reports.read(song('Bad Dreams'), now + 1000);
    expect(reports.read(song('Bad Dreams', { state: 'paused' }), now + 2000))
      .toEqual({ playing: expect.objectContaining({ state: 'paused' }) });
  });

  it('freezes a deferred pause at the time of the first paused report', () => {
    const reports = new HomePodReports();
    reports.read(song('Go Easy'), now - 1000);
    const playing = song('Bad Dreams', { duration: 100, position: 0, positionAt: now });
    const paused = { ...playing, state: 'paused' } as const;
    reports.read(playing, now);
    reports.read(paused, now + 1000);
    reports.read(paused, now + 2000);
    expect(reports.read(paused, now + TRACK_CHANGE_MS).playing)
      .toMatchObject({ state: 'paused', position: 1, positionAt: now + 1000 });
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
  const readRecording = (name: string): RecordingFile =>
    JSON.parse(readFileSync(join(import.meta.dirname, 'recordings', name), 'utf8'));

  async function replayInTime(name: string) {
    const file = readRecording(name);
    const start = mrpStart(file.entries)!;
    const clock = new ReplayClock(start);
    const transport = new ReplayMrp(file.entries, clock);
    const session = new MrpSession(transport, { clientId: 'client', name: 'Replay', now: () => clock.now() });
    const player = new MrpPlayer(session, true, clock);
    await player.start();
    const seen: { at: number; playing: Playing }[] = [{ at: clock.now() - start, playing: player.playing }];
    player.on('change', () => seen.push({ at: clock.now() - start, playing: player.playing }));
    await transport.finish();
    player.close();
    return seen;
  }

  it.each([
    { name: 'audioaccessory5-1-skips.json', durations: [161.241, 100.361, 94.081] },
    { name: 'audioaccessory11-1-skips.json', durations: [224.901, 153.441, 66.881] },
  ])('$name', async ({ name, durations }) => {
    const seen = await replayInTime(name);
    const titles = [...new Set(seen.map(each => each.playing.title))];
    expect(titles).toHaveLength(3);
    // Each item's length is its own: never the last item's.
    const lengths = new Map<string, Set<number>>();
    for (const { playing } of seen) {
      if (playing.duration === undefined) continue;
      lengths.set(playing.title, (lengths.get(playing.title) ?? new Set()).add(playing.duration));
    }
    expect(titles.map(title => [...(lengths.get(title) ?? [])])).toEqual(durations.map(duration => [duration]));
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

  it('replays the HomePod mini at its pause when the recording ends before resume', async () => {
    const { box, entries } = readRecording('audioaccessory5-1-skips.json');
    const pause = entries.findIndex(entry => entry.at > 25_000 && entry.direction === 'in' &&
      (fromJson(entry.message) as ProtocolMessage)['.setStateMessage']?.playbackState === 2);
    expect(pause).toBeGreaterThan(0);
    const result = await replay(entries.slice(0, pause + 1), { name: 'Box', model: box.model });
    expect(result.player?.playing.state).toBe('paused');
    expect(result.player?.playing.position).toBeCloseTo(9.82, 1);
  });

  it('runs a pending pause recheck at the final snapshot even without another message', async () => {
    const { box, entries } = readRecording('audioaccessory5-1-skips.json');
    const pause = entries.find(entry => entry.at > 25_000 && entry.direction === 'in' &&
      (fromJson(entry.message) as ProtocolMessage)['.setStateMessage']?.playbackState === 2)!;
    const pauseAt = 19_000;
    const pausedEntries = [...entries.filter(entry => entry.at < pauseAt), { ...pause, at: pauseAt }];
    const boxInfo = { name: 'Box', model: box.model };
    expect((await replay(pausedEntries, boxInfo)).player?.playing.state).toBe('playing');
    const later = await replay(pausedEntries, boxInfo, 20_000);
    expect(later.player?.playing).toMatchObject({ state: 'paused', positionAt: mrpStart(entries)! + pauseAt });
  });
});
