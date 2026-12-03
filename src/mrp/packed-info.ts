// What an Apple TV packs into a playing item's `nowPlayingInfoData`: a
// binary property list that NSKeyedArchiver wrote. The TV app puts an
// episode's season and number there, as AVKit's metadata identifiers, and
// leaves MRP's own season and episode fields empty.
//
// The bytes come from the network, so the reader checks every offset,
// builds each object once, refuses cycles and reads only the types a keyed
// archive uses. Anything else makes the whole of it unreadable, which says
// nothing.

import { episodeOf, seasonOf } from "./numbers.js";

/** What the item's packed info adds, where it says. */
export type NowPlayingData = {
  season?: number;
  episode?: number;
  episodeTitle?: string;
};

const seasonId = "avkt/com.apple.avkit.seasonNumber";
const episodeId = "avkt/com.apple.avkit.episodeNumber";
const episodeTitleId = "mdta/com.apple.hls.episode-title";

// The TVs send about 1 KB with a few dozen objects.
const maxObjects = 4_096;
const maxDecodeWork = 256 * 1_024;
// A reference takes space in temporary arrays and in the decoded collection.
const entryCost = 16;
type Charge = (work: number) => void;

class Malformed extends Error {
  override name = "Malformed";
}

/** A keyed archive's reference to one of its objects. */
class Uid {
  constructor(readonly index: number) {}
}

type Value =
  | null
  | boolean
  | number
  | string
  | Uint8Array
  | Uid
  | Value[]
  | Map<string, Value>;

function check(condition: boolean): asserts condition {
  if (!condition) throw new Malformed();
}

/** A big-endian unsigned integer of 1 to 8 bytes, within a safe integer. */
function unsigned(bytes: Uint8Array, at: number, size: number) {
  check(size >= 1 && size <= 8 && at >= 0 && at + size <= bytes.length);
  let value = 0;
  for (let i = 0; i < size; i += 1) value = value * 256 + bytes[at + i]!;
  check(Number.isSafeInteger(value));
  return value;
}

const text = (bytes: Uint8Array, at: number, size: number, wide: boolean) => {
  const copy = Buffer.from(bytes.subarray(at, at + size));
  return wide ? copy.swap16().toString("utf16le") : copy.toString("latin1");
};

/** A binary property list, version 00, as plain values. */
function readPlist(bytes: Uint8Array, charge: Charge): Value {
  check(bytes.length >= 8 + 32);
  check(text(bytes, 0, 8, false) === "bplist00");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const trailer = bytes.length - 32;
  const offsetSize = bytes[trailer + 6]!;
  const refSize = bytes[trailer + 7]!;
  const count = unsigned(bytes, trailer + 8, 8);
  const top = unsigned(bytes, trailer + 16, 8);
  const table = unsigned(bytes, trailer + 24, 8);
  check(count >= 1 && count <= maxObjects && top < count);
  check(refSize >= 1 && refSize <= 8);
  check(table >= 8 && table + count * offsetSize <= trailer);

  const built = new Map<number, Value>();
  const building = new Set<number>();

  // Where an object's contents end may run up to the offset table.
  function within(at: number, size: number) {
    check(at >= 8 && size >= 0 && at + size <= table);
  }

  function length(at: number, info: number): [count: number, start: number] {
    if (info !== 0x0f) return [info, at + 1];
    const marker = bytes[at + 1];
    check(marker !== undefined && marker >> 4 === 0x1);
    const size = 1 << (marker & 0x0f);
    within(at + 2, size);
    return [unsigned(bytes, at + 2, size), at + 2 + size];
  }

  function refs(start: number, n: number) {
    within(start, n * refSize);
    charge(n * entryCost);
    return Array.from({ length: n }, (_, i) =>
      unsigned(bytes, start + i * refSize, refSize),
    );
  }

  function object(index: number): Value {
    check(index < count);
    const done = built.get(index);
    if (done !== undefined) return done;
    check(!building.has(index));
    building.add(index);
    const at = unsigned(bytes, table + index * offsetSize, offsetSize);
    within(at, 1);
    const marker = bytes[at]!;
    const type = marker >> 4;
    const info = marker & 0x0f;
    let value: Value;
    switch (type) {
      case 0x0:
        check(info === 0x0 || info === 0x8 || info === 0x9);
        value = info === 0x0 ? null : info === 0x9;
        break;
      case 0x1: {
        const size = 1 << info;
        within(at + 1, size);
        // Integers beyond JavaScript's safe range add no episode details.
        if (size === 16) {
          value = null;
        } else if (size === 8) {
          const signed = Number(view.getBigInt64(at + 1));
          value = Number.isSafeInteger(signed) ? signed : null;
        } else {
          value = unsigned(bytes, at + 1, size);
        }
        break;
      }
      case 0x2:
      case 0x3: {
        // A real, or a date as seconds since 2001.
        const size = type === 0x3 ? 8 : 1 << info;
        check(size === 4 || size === 8);
        within(at + 1, size);
        value = size === 4 ? view.getFloat32(at + 1) : view.getFloat64(at + 1);
        break;
      }
      case 0x4: {
        const [n, start] = length(at, info);
        within(start, n);
        charge(n);
        value = bytes.slice(start, start + n);
        break;
      }
      case 0x5:
      case 0x6: {
        const [n, start] = length(at, info);
        const wide = type === 0x6;
        const size = wide ? 2 * n : n;
        within(start, size);
        charge(2 * size);
        value = text(bytes, start, size, wide);
        break;
      }
      case 0x8:
        within(at + 1, info + 1);
        value = new Uid(unsigned(bytes, at + 1, info + 1));
        break;
      case 0xa:
      case 0xc: {
        const [n, start] = length(at, info);
        value = refs(start, n).map(object);
        break;
      }
      case 0xd: {
        const [n, start] = length(at, info);
        const keys = refs(start, n);
        const values = refs(start + n * refSize, n);
        const map = new Map<string, Value>();
        keys.forEach((key, i) => {
          const name = object(key);
          if (typeof name === "string") map.set(name, object(values[i]!));
        });
        value = map;
        break;
      }
      default:
        throw new Malformed();
    }
    building.delete(index);
    built.set(index, value);
    return value;
  }

  return object(top);
}

const dictionaries = new Set(["NSDictionary", "NSMutableDictionary"]);
const lists = new Set([
  "NSArray",
  "NSMutableArray",
  "NSSet",
  "NSMutableSet",
  "NSOrderedSet",
  "NSMutableOrderedSet",
]);

/**
 * A keyed archive's root as plain values: dictionaries as maps, lists as
 * arrays, and an object of another class as a map of what it encoded.
 */
function unarchive(plist: Value, charge: Charge): Value {
  check(plist instanceof Map && plist.get("$archiver") === "NSKeyedArchiver");
  const listed = plist.get("$objects");
  const top = plist.get("$top");
  check(Array.isArray(listed) && top instanceof Map);
  const objects: Value[] = listed;
  const root = top.get("root");
  check(root instanceof Uid);

  const built = new Map<number, Value>();
  const building = new Set<number>();

  const uids = (value: Value | undefined) => {
    check(Array.isArray(value));
    charge(value.length * entryCost);
    check(value.every((each) => each instanceof Uid));
    return value as Uid[];
  };

  function resolve(value: Value | undefined): Value {
    check(value !== undefined);
    if (!(value instanceof Uid)) return value;
    const done = built.get(value.index);
    if (done !== undefined) return done;
    check(value.index < objects.length && !building.has(value.index));
    building.add(value.index);
    const raw = objects[value.index]!;
    let out: Value = raw;
    if (raw === "$null") {
      out = null;
    } else if (raw instanceof Map && raw.get("$class") instanceof Uid) {
      const kind = objects[(raw.get("$class") as Uid).index];
      const name = kind instanceof Map ? kind.get("$classname") : undefined;
      check(typeof name === "string");
      if (dictionaries.has(name)) {
        const keys = uids(raw.get("NS.keys")).map(resolve);
        const values = uids(raw.get("NS.objects"));
        check(keys.length === values.length);
        const map = new Map<string, Value>();
        keys.forEach((key, i) => {
          if (typeof key === "string") map.set(key, resolve(values[i]));
        });
        out = map;
      } else if (lists.has(name)) {
        out = uids(raw.get("NS.objects")).map(resolve);
      } else if (name === "NSString" || name === "NSMutableString") {
        out = resolve(raw.get("NS.string"));
      } else if (name === "NSData" || name === "NSMutableData") {
        out = resolve(raw.get("NS.bytes"));
      } else {
        charge(raw.size * entryCost);
        const map = new Map<string, Value>();
        for (const [key, each] of raw) {
          if (key !== "$class") map.set(key, resolve(each));
        }
        out = map;
      }
    }
    building.delete(value.index);
    built.set(value.index, out);
    return out;
  }

  return resolve(root);
}

/** The first usable value for each episode detail, in any dictionary within. */
function findEpisodeData(root: Value): NowPlayingData {
  let season: number | undefined;
  let episode: number | undefined;
  let episodeTitle: string | undefined;
  const seen = new Set<object>();
  const visit = (value: Value) => {
    if (
      season !== undefined &&
      episode !== undefined &&
      episodeTitle !== undefined
    ) {
      return;
    }
    if (value instanceof Map) {
      if (seen.has(value)) return;
      seen.add(value);
      season ??= seasonOf(numberOf(value.get(seasonId)));
      episode ??= episodeOf(numberOf(value.get(episodeId)));
      if (episodeTitle === undefined) {
        const title = value.get(episodeTitleId);
        if (typeof title === "string") episodeTitle = title.trim() || undefined;
      }
      for (const each of value.values()) visit(each);
    } else if (Array.isArray(value)) {
      if (seen.has(value)) return;
      seen.add(value);
      for (const each of value) visit(each);
    }
  };
  visit(root);
  return {
    ...(season !== undefined && { season }),
    ...(episode !== undefined && { episode }),
    ...(episodeTitle !== undefined && { episodeTitle }),
  };
}

/** A season or episode number, which AVKit sends as text. */
function numberOf(value: Value | undefined) {
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= 0 ? value : undefined;
  }
  if (typeof value === "string" && /^\d{1,6}$/.test(value.trim())) {
    return Number(value.trim());
  }
  return undefined;
}

/** What a playing item's packed info says, or nothing where it can't be read. */
export function nowPlayingDataOf(bytes: Uint8Array): NowPlayingData {
  let remaining = maxDecodeWork;
  const charge: Charge = (work) => {
    remaining -= work;
    check(remaining >= 0);
  };
  try {
    const root = unarchive(readPlist(bytes, charge), charge);
    return findEpisodeData(root);
  } catch (error) {
    // A RangeError is a nesting too deep for the stack.
    if (error instanceof Malformed || error instanceof RangeError) return {};
    throw error;
  }
}

type PlainValue = string | number | Uid | PlainValue[] | Map<string, PlainValue>;

/** A binary property list of plain values, version 00, for fewer than 256 objects. */
function writePlist(root: PlainValue): Buffer {
  const objects: Buffer[] = [];
  const head = (type: number, count: number) =>
    count < 15
      ? Buffer.from([(type << 4) | count])
      : Buffer.from([(type << 4) | 0x0f, 0x11, count >> 8, count & 0xff]);
  const add = (value: PlainValue): number => {
    const index = objects.length;
    objects.push(Buffer.alloc(0));
    if (typeof value === "string") {
      const ascii = /^[\x00-\x7f]*$/.test(value);
      const text = ascii
        ? Buffer.from(value, "latin1")
        : Buffer.from(value, "utf16le").swap16();
      objects[index] = Buffer.concat([
        head(ascii ? 0x5 : 0x6, ascii ? text.length : text.length / 2),
        text,
      ]);
    } else if (typeof value === "number") {
      const out = Buffer.alloc(9);
      out[0] = 0x13;
      out.writeBigInt64BE(BigInt(value), 1);
      objects[index] = out;
    } else if (value instanceof Uid) {
      objects[index] = Buffer.from([0x80, value.index]);
    } else if (Array.isArray(value)) {
      const refs = value.map(add);
      objects[index] = Buffer.concat([head(0xa, refs.length), Buffer.from(refs)]);
    } else {
      const keys = [...value.keys()].map(add);
      const values = [...value.values()].map(add);
      objects[index] = Buffer.concat([
        head(0xd, keys.length),
        Buffer.from(keys),
        Buffer.from(values),
      ]);
    }
    return index;
  };
  add(root);
  if (objects.length >= 256) throw new RangeError("Too many objects");
  const header = Buffer.from("bplist00", "latin1");
  const offsets: number[] = [];
  let at = header.length;
  for (const each of objects) {
    offsets.push(at);
    at += each.length;
  }
  const table = Buffer.alloc(objects.length * 4);
  offsets.forEach((offset, i) => table.writeUInt32BE(offset, i * 4));
  const trailer = Buffer.alloc(32);
  trailer[6] = 4;
  trailer[7] = 1;
  trailer.writeBigUInt64BE(BigInt(objects.length), 8);
  trailer.writeBigUInt64BE(0n, 16);
  trailer.writeBigUInt64BE(BigInt(at), 24);
  return Buffer.concat([header, ...objects, table, trailer]);
}

/**
 * Packed info that says only `data`, as a keyed archive the reader takes:
 * what a scrubbed recording keeps of the box's own.
 */
export function packNowPlayingData(data: NowPlayingData): Buffer {
  const details = new Map<string, PlainValue>();
  if (data.season !== undefined) details.set(seasonId, String(data.season));
  if (data.episode !== undefined) details.set(episodeId, String(data.episode));
  if (data.episodeTitle !== undefined) details.set(episodeTitleId, data.episodeTitle);
  return writePlist(
    new Map<string, PlainValue>([
      ["$archiver", "NSKeyedArchiver"],
      ["$version", 100000],
      ["$top", new Map([["root", new Uid(1)]])],
      ["$objects", ["$null", details]],
    ]),
  );
}
