/**
 * Recording a session: every message on a connection, decrypted and decoded, as JSON. A recording
 * of a real box, scrubbed of names and ids, becomes a test that replays what the box said.
 */
import { OpackFloat } from './companion/opack.js';
import { DEFAULT_PLAYER } from './mrp/player-state.js';
import { nowPlayingDataOf, packNowPlayingData } from './mrp/packed-info.js';
import { pictureTypeOf } from './mrp/playing.js';

/** The connections a recording covers. */
export type Channel = 'companion' | 'mrp';

/** One message on a connection. */
export interface Recorded {
  channel: Channel;
  /** `in` from the box, `out` to it. */
  direction: 'in' | 'out';
  /** Milliseconds since the connection's first message. */
  at: number;
  /** The MRP clock at offset zero, in milliseconds since 1970, on the first entry when known. */
  startedAt?: number;
  /** The message, as `toJson` writes it. */
  message: Json;
}

/** Takes each message as it passes; it must not throw. */
export type Recorder = (entry: Recorded) => void;

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/**
 * A decoded message as JSON: bytes as `{ $bytes: base64 }`, big integers as `{ $bigint }`, OPACK
 * floats as `{ $float }` and OPACK dictionaries, whose keys need not be strings, as `{ $map }`.
 * A finite budget limits the expanded entry, including repeated references.
 * @throws RangeError when the conversion exceeds the budget
 */
export function toJson(value: unknown, budget = Infinity): Json {
  const spend = (size: number): void => {
    budget -= size;
    if (budget < 0) throw new RangeError('Recording entry is over the limit');
  };
  const visit = (value: unknown): Json => {
    spend(32); // Allow for the value, its wrapper and structural overhead.
    if (value === null || value === undefined) return null;
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string') {
      spend(6 * value.length); // A UTF-16 code unit can take six bytes when escaped as JSON.
      return value;
    }
    if (typeof value === 'number') return Number.isFinite(value) ? value : { $number: String(value) };
    if (typeof value === 'bigint') {
      const digits = value.toString();
      spend(digits.length);
      return { $bigint: digits };
    }
    if (value instanceof OpackFloat) return { $float: visit(value.value) };
    if (value instanceof Uint8Array) {
      spend(4 * Math.ceil(value.byteLength / 3));
      return { $bytes: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64') };
    }
    if (Array.isArray(value)) {
      const items: Json[] = [];
      for (const each of value) items.push(visit(each));
      return items;
    }
    if (value instanceof Map) {
      const entries: Json[] = [];
      for (const [key, each] of value) entries.push([visit(key), visit(each)]);
      return { $map: entries };
    }
    if (typeof value === 'object') {
      const out: { [key: string]: Json } = {};
      for (const [key, each] of Object.entries(value)) {
        if (each === undefined) continue;
        spend(6 * key.length);
        out[key] = visit(each);
      }
      return out;
    }
    return null;
  };
  return visit(value);
}

/** JSON from `toJson` as the values it came from. */
export function fromJson(value: Json): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(fromJson);
  if ('$bytes' in value && typeof value.$bytes === 'string') return Buffer.from(value.$bytes, 'base64');
  if ('$bigint' in value && typeof value.$bigint === 'string') return BigInt(value.$bigint);
  if ('$float' in value) return new OpackFloat(fromJson(value.$float) as number);
  if ('$number' in value && typeof value.$number === 'string') return Number(value.$number);
  if ('$map' in value && Array.isArray(value.$map)) {
    return new Map((value.$map as Json[][]).map(([key, each]) => [fromJson(key!), fromJson(each!)]));
  }
  const out: Record<string, unknown> = {};
  for (const [key, each] of Object.entries(value)) out[key] = fromJson(each);
  return out;
}

/** Collects a session's messages, timed from its first. */
export function createRecording(): { recorder: Recorder; entries: Recorded[] } {
  const entries: Recorded[] = [];
  return { entries, recorder: entry => { entries.push(entry); } };
}

/** Strings kept as they are: what kind of box and app it is, and protocol words, never who or what. */
const keptStrings = new Set([
  '_em', '_ec', '_srvT', '_sv', 'bundleIdentifier', 'localizedModelName', 'modelID',
  'systemBuildVersion', 'systemMediaApplication', 'applicationBundleIdentifier', 'applicationBundleVersion',
  'parentApplicationBundleIdentifier', 'protocolVersion', 'model', 'sourceVersion', 'osBuildVersion',
]);

/** Values kept wherever they appear: protocol constants that a box sends in place of an id. */
const keptValues = new Set([DEFAULT_PLAYER]);

const appleEpochMs = Date.UTC(2001, 0, 1);
const scrubbedStart = Date.UTC(2020, 0, 1);

function isPlaybackTime(key: string, parent: string): boolean {
  return key === 'elapsedTimeTimestamp' || (key === 'timestamp' && parent === 'nowPlayingInfo');
}

/** Older recordings only have offsets. Estimate their start from the least delayed position sample. */
export function mrpStart(entries: readonly Recorded[]): number | undefined {
  const recorded = entries.find(entry => entry.channel === 'mrp' && Number.isFinite(entry.startedAt))?.startedAt;
  if (recorded !== undefined) return recorded;
  let latest = -Infinity;
  const visit = (value: Json, parent: string, at: number): void => {
    if (value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const each of value) visit(each, parent, at);
      return;
    }
    for (const [key, each] of Object.entries(value)) {
      if (isPlaybackTime(key, parent) && typeof each === 'number' && each > 0 && Number.isFinite(each)) {
        latest = Math.max(latest, appleEpochMs + each * 1000 - at);
      } else {
        visit(each, key, at);
      }
    }
  };
  for (const entry of entries) {
    if (entry.channel === 'mrp' && entry.direction === 'in') visit(entry.message, '', entry.at);
  }
  return Number.isFinite(latest) ? Math.round(latest) : undefined;
}

/**
 * A recording with every name, id, title and key replaced and playback times shifted.
 * Each distinct string becomes the same placeholder wherever it appears, so what was equal
 * stays equal. Bytes keep their length and only the contents needed to replay pictures and
 * packed season and episode information.
 */
export function scrub(entries: readonly Recorded[]): Recorded[] {
  const start = mrpStart(entries);
  const shift = start === undefined ? 0 : scrubbedStart - start;
  const placeholders = new Map<string, string>();
  const placeholder = (key: string, text: string): string => {
    if (text === '') return text;
    // A 64-bit number arrives as a string of digits and must stay one: a timestamp as it is,
    // anything else (a store's or a library's id) as another number.
    const digits = /^-?\d+$/.test(text);
    if (digits && key === 'timestamp') return text;
    let found = placeholders.get(text);
    if (!found) placeholders.set(text, found = digits ? String(placeholders.size + 1) : `${key.replace(/^[._]+/, '') || 'value'}-${placeholders.size + 1}`);
    return found;
  };
  const bytes = (key: string, base64: string): Json => {
    const data = Buffer.from(base64, 'base64');
    if (key === 'nowPlayingInfoData') {
      // What the library reads of it, its numbers kept and its title replaced, rewritten.
      const { episodeTitle, ...numbers } = nowPlayingDataOf(data);
      const title = episodeTitle === undefined ? {} : { episodeTitle: placeholder('episodeTitle', episodeTitle) };
      return { $bytes: packNowPlayingData({ ...numbers, ...title }).toString('base64') };
    }
    const out = Buffer.alloc(data.length);
    const type = key === 'artworkData' ? pictureTypeOf(data) : null;
    if (type === 'image/jpeg') data.copy(out, 0, 0, 2);
    if (type === 'image/png') data.copy(out, 0, 0, 4);
    if (type === 'image/webp') {
      data.copy(out, 0, 0, 4);
      data.copy(out, 8, 8, 12);
    }
    return { $bytes: out.toString('base64') };
  };
  // A Companion message's `_i` names the request; deeper down, `_i` is a client's id.
  const kept = (key: string, depth: number) => key === '_i' ? depth === 1 : keptStrings.has(key);
  const visit = (key: string, value: Json, depth: number, mrp: boolean, parent = ''): Json => {
    if (mrp && isPlaybackTime(key, parent) && typeof value === 'number' && value > 0) return value + shift / 1000;
    if (typeof value === 'string') return kept(key, depth) || keptValues.has(value) ? value : placeholder(key, value);
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(each => visit(key, each, depth + 1, mrp, parent));
    if ('$bytes' in value && typeof value.$bytes === 'string') return bytes(key, value.$bytes);
    // A 64-bit OPACK integer can be an id, like a 64-bit protobuf number.
    if ('$bigint' in value && typeof value.$bigint === 'string') return { $bigint: placeholder(key, value.$bigint) };
    if ('$map' in value && Array.isArray(value.$map)) {
      return {
        $map: (value.$map as Json[][]).map(([name, each]) => {
          const label = typeof name === 'string' ? name : key;
          return [name!, visit(label, each!, depth + 1, mrp, key)];
        }),
      };
    }
    const out: { [key: string]: Json } = {};
    for (const [name, each] of Object.entries(value)) {
      if (mrp && name === 'playbackStateTimestamp') continue;
      out[name] = name.startsWith('$') ? each : visit(name, each, depth + 1, mrp, key);
    }
    return out;
  };
  let hasOrigin = false;
  return entries.map(({ startedAt: _startedAt, ...entry }) => {
    const mrp = entry.channel === 'mrp';
    const origin = mrp && !hasOrigin && start !== undefined ? { startedAt: scrubbedStart } : {};
    hasOrigin ||= mrp;
    return { ...entry, ...origin, message: visit('', entry.message, 0, mrp) };
  });
}
