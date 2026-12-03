/**
 * Recording a session: every message on a connection, decrypted and decoded, as JSON. A recording
 * of a real box, scrubbed of names and ids, becomes a test that replays what the box said.
 */
import { OpackFloat } from './companion/opack.js';
import { DEFAULT_PLAYER } from './mrp/player-state.js';
import { nowPlayingDataOf, packNowPlayingData } from './mrp/packed-info.js';

/** The connections a recording covers. */
export type Channel = 'companion' | 'mrp';

/** One message on a connection. */
export interface Recorded {
  channel: Channel;
  /** `in` from the box, `out` to it. */
  direction: 'in' | 'out';
  /** Milliseconds since the connection's first message. */
  at: number;
  /** The message, as `toJson` writes it. */
  message: Json;
}

/** Takes each message as it passes; it must not throw. */
export type Recorder = (entry: Recorded) => void;

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/**
 * A decoded message as JSON: bytes as `{ $bytes: base64 }`, big integers as `{ $bigint }`, OPACK
 * floats as `{ $float }` and OPACK dictionaries, whose keys need not be strings, as `{ $map }`.
 */
export function toJson(value: unknown): Json {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : { $number: String(value) };
  if (typeof value === 'bigint') return { $bigint: value.toString() };
  if (value instanceof OpackFloat) return { $float: toJson(value.value) };
  if (value instanceof Uint8Array) return { $bytes: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64') };
  if (Array.isArray(value)) return value.map(toJson);
  if (value instanceof Map) return { $map: [...value].map(([key, each]) => [toJson(key), toJson(each)]) };
  if (typeof value === 'object') {
    const out: { [key: string]: Json } = {};
    for (const [key, each] of Object.entries(value)) if (each !== undefined) out[key] = toJson(each);
    return out;
  }
  return null;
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
  '_em', '_ec', '_srvT', '_sv', 'bundleIdentifier', 'displayName', 'localizedModelName', 'modelID',
  'systemBuildVersion', 'systemMediaApplication', 'applicationBundleIdentifier', 'applicationBundleVersion',
  'parentApplicationBundleIdentifier', 'protocolVersion', 'model', 'sourceVersion', 'osBuildVersion',
]);

/** Values kept wherever they appear: protocol constants that a box sends in place of an id. */
const keptValues = new Set([DEFAULT_PLAYER]);

/** Bytes kept from the start: enough to tell a picture's type. */
const pictureFields = new Set(['artworkData']);

/**
 * A recording with every name, id, title and key replaced. Each distinct string becomes the
 * same placeholder wherever it appears, so what was equal stays equal; bytes keep their length
 * but not their contents, except a picture's first bytes, which say its type, and an item's
 * packed info, which keeps its season and episode.
 */
export function scrub(entries: readonly Recorded[]): Recorded[] {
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
    const kept = pictureFields.has(key) ? Math.min(data.length, 16) : 0;
    const out = Buffer.alloc(data.length);
    data.copy(out, 0, 0, kept);
    return { $bytes: out.toString('base64') };
  };
  // A Companion message's `_i` names the request; deeper down, `_i` is a client's id.
  const kept = (key: string, depth: number) => key === '_i' ? depth === 1 : keptStrings.has(key);
  const visit = (key: string, value: Json, depth: number): Json => {
    if (typeof value === 'string') return kept(key, depth) || keptValues.has(value) ? value : placeholder(key, value);
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(each => visit(key, each, depth + 1));
    if ('$bytes' in value && typeof value.$bytes === 'string') return bytes(key, value.$bytes);
    if ('$map' in value && Array.isArray(value.$map)) {
      return {
        $map: (value.$map as Json[][]).map(([name, each]) => {
          const label = typeof name === 'string' ? name : key;
          return [name!, visit(label, each!, depth + 1)];
        }),
      };
    }
    const out: { [key: string]: Json } = {};
    for (const [name, each] of Object.entries(value)) {
      out[name] = name.startsWith('$') ? each : visit(name, each, depth + 1);
    }
    return out;
  };
  return entries.map(entry => ({ ...entry, message: visit('', entry.message, 0) }));
}
