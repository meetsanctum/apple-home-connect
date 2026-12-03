import { describe, expect, it } from "vitest";

import { nowPlayingDataOf, packNowPlayingData } from "../packed-info.js";
import {
  episodeTitle,
  numbersInAList,
  repeatedEpisodeDetails,
  tvAppEpisode,
} from "./packed-info-fixtures.js";

// A keyed archive whose dictionary holds itself under the season's key.
const archiveHoldingItself = Buffer.from(
  "YnBsaXN0MDDUAQIDBAUGGBtZJGFyY2hpdmVyWCRvYmplY3RzVCR0b3BYJHZlcnNpb25fEA9OU0tleWVkQXJjaGl2ZXKkBwgRElUkbnVsbNMJCgsMDQ9WJGNsYXNzV05TLmtleXNaTlMub2JqZWN0c4ADoQ6AAqEQgAFfECFhdmt0L2NvbS5hcHBsZS5hdmtpdC5zZWFzb25OdW1iZXLSExQVFlgkY2xhc3Nlc1okY2xhc3NuYW1lohYXXE5TRGljdGlvbmFyeVhOU09iamVjdNEZGlRyb290gAESAAGGoAgRGyQpMkRJT1ZdZXBydHZ4ep6jrLe6x9DT2NoAAAAAAAABAQAAAAAAAAAcAAAAAAAAAAAAAAAAAAAA3w==",
  "base64",
);

/** A property list of one array that lists itself. */
function arrayHoldingItself() {
  const bytes = new Uint8Array(8 + 2 + 1 + 32);
  bytes.set(Buffer.from("bplist00", "latin1"));
  bytes.set([0xa1, 0x00], 8); // An array of one: object 0.
  bytes[10] = 8; // The offset table: object 0 at byte 8.
  const trailer = 11;
  bytes[trailer + 6] = 1; // Offsets in one byte,
  bytes[trailer + 7] = 1; // references in one byte,
  bytes[trailer + 15] = 1; // one object,
  bytes[trailer + 23] = 0; // the top one 0,
  bytes[trailer + 31] = 10; // the table at byte 10.
  return bytes;
}

/** Replace the fixture's main-content start time with another plist value. */
function withMainContentStartTime(value: Uint8Array) {
  const tableOffset = tvAppEpisode.readUInt32BE(tvAppEpisode.length - 4);
  const tableAndTrailer = Buffer.from(tvAppEpisode.subarray(tableOffset));
  const mainContentStartTimeIndex = 52;
  tableAndTrailer.writeUInt16BE(tableOffset, mainContentStartTimeIndex * 2);
  tableAndTrailer.writeUInt32BE(
    tableOffset + value.length,
    tableAndTrailer.length - 4,
  );
  return Buffer.concat([
    tvAppEpisode.subarray(0, tableOffset),
    value,
    tableAndTrailer,
  ]);
}

describe("an item's packed now-playing info", () => {
  it("gives the season, the episode and its title, as the TV app packs them", () => {
    expect(tvAppEpisode).toHaveLength(933);
    expect(nowPlayingDataOf(tvAppEpisode)).toEqual({
      season: 1,
      episode: 1,
      episodeTitle,
    });
  });

  it("reads numbers as numbers, wherever the dictionary is", () => {
    expect(nowPlayingDataOf(numbersInAList)).toEqual({
      season: 3,
      episode: 12,
    });
  });

  it("reads episode details beside a negative integer", () => {
    const minusOne = Buffer.alloc(9, 0xff);
    minusOne[0] = 0x13; // An eight-byte integer.
    expect(nowPlayingDataOf(withMainContentStartTime(minusOne))).toEqual({
      season: 1,
      episode: 1,
      episodeTitle,
    });
  });

  it.each([
    ["eight-byte", Buffer.from("130020000000000001", "hex")],
    ["sixteen-byte", Buffer.from("1400000000000000008000000000000000", "hex")],
  ])(
    "reads episode details beside an unrepresentable %s integer",
    (_, value) => {
      expect(nowPlayingDataOf(withMainContentStartTime(value))).toEqual({
        season: 1,
        episode: 1,
        episodeTitle,
      });
    },
  );

  it("takes the first usable value for each episode detail", () => {
    expect(nowPlayingDataOf(repeatedEpisodeDetails)).toEqual({
      season: 0,
      episode: 12,
      episodeTitle: "Episode title",
    });
  });

  it("rejects a collection that exceeds the archive's decoding budget", () => {
    const list = Buffer.alloc(4 + 16_384, 25); // References to true.
    list.set([0xaf, 0x11, 0x40, 0x00]); // An array of 16,384 values.
    expect(nowPlayingDataOf(withMainContentStartTime(list))).toEqual({});
  });

  it("reads a copy inside a larger buffer", () => {
    const larger = new Uint8Array(tvAppEpisode.length + 20);
    larger.set(tvAppEpisode, 10);
    expect(
      nowPlayingDataOf(larger.subarray(10, 10 + tvAppEpisode.length)),
    ).toMatchObject({ season: 1, episode: 1 });
  });

  it("says nothing of what isn't a keyed archive", () => {
    expect(nowPlayingDataOf(new Uint8Array())).toEqual({});
    expect(nowPlayingDataOf(Buffer.from("not a property list"))).toEqual({});
    expect(nowPlayingDataOf(arrayHoldingItself())).toEqual({});
    expect(nowPlayingDataOf(archiveHoldingItself)).toEqual({});
  });

  it("never throws on a cut or damaged archive", () => {
    for (let end = 0; end < tvAppEpisode.length; end += 1) {
      expect(() =>
        nowPlayingDataOf(tvAppEpisode.subarray(0, end)),
      ).not.toThrow();
    }
    for (let at = 0; at < tvAppEpisode.length; at += 1) {
      for (const byte of [0x00, 0x7f, 0xff]) {
        const damaged = Uint8Array.from(tvAppEpisode);
        damaged[at] = byte;
        expect(() => nowPlayingDataOf(damaged)).not.toThrow();
      }
    }
  });
});

it("packs what it reads, and reads it back", () => {
  for (const data of [
    { season: 3, episode: 12, episodeTitle: "Zwölf Uhr" },
    { episode: 1 },
    {},
  ]) {
    expect(nowPlayingDataOf(packNowPlayingData(data))).toEqual(data);
  }
});
