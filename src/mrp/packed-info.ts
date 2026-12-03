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
import {
  Malformed,
  Uid,
  check,
  readPlist,
  writePlist,
  type Charge,
  type PlainValue,
  type Value,
} from "../util/plist.js";

// The TVs send about 1 KB with a few dozen objects.
const maxDecodeWork = 256 * 1_024;
// A reference takes space in temporary arrays and in the decoded collection.
const entryCost = 16;

/** What the item's packed info adds, where it says. */
export type NowPlayingData = {
  season?: number;
  episode?: number;
  episodeTitle?: string;
};

const seasonId = "avkt/com.apple.avkit.seasonNumber";
const episodeId = "avkt/com.apple.avkit.episodeNumber";
const episodeTitleId = "mdta/com.apple.hls.episode-title";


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
