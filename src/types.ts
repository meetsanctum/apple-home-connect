/** The public shapes: where a box is, the options every call takes, and what each call returns. */
import type { Logger } from './logger.js';
import type { Recorder } from './record.js';
import type { Keys, PairingService } from './keys.js';

/** Where one of a box's services answers, as its announcement gives it. */
export interface Endpoint {
  address: string;
  port: number;
}

/** A box's Companion service, with the name and model it announces on AirPlay. */
export interface CompanionEndpoint extends Endpoint {
  /** Its name, as the box announces it. */
  name: string;
  /** Its model, as AirPlay announces it: "AppleTV14,1". */
  model: string;
}

/** What every call takes. */
export interface Options {
  /** Where the library logs what it does; nothing is logged without one. */
  logger?: Logger;
}

/** Options for an authenticated connection. */
export interface ConnectionOptions extends Options {
  /** Takes decoded messages for recording a session. Entries over the recording limit are skipped. */
  recorder?: Recorder;
}

/** A pairing whose code is on the box's screen. */
export interface Pairing<Service extends PairingService = PairingService> {
  /**
   * Finishes it with the code, which closes it either way.
   * @throws WrongCode, CodeExpired, Unreachable, Refused, ProtocolError or Closed
   */
  finish(code: string): Promise<Keys<Service>>;
  /** Ends it without a code; the box takes the code off its screen. */
  close(): void;
}

/** Whether the box says it's on. */
export type Power = 'on' | 'off' | 'unknown';

/** Whether the box takes volume up and down. */
export type VolumeSteps = 'available' | 'unavailable' | 'unknown';

/** Options for a Companion link. */
export interface LinkOptions extends ConnectionOptions {
  /**
   * The id this client gives the box, as a MAC address. The default comes from the keys' client
   * id, which no other client shares. Clients with the same id take each other's events.
   */
  clientDeviceId?: string;
  /** How often to ask the box something it must answer while connected; default 60 s. */
  checkEveryMs?: number;
}

/** A Companion connection to one box: its power, volume steps and media controls. */
export interface Link {
  readonly power: Power;
  readonly volume: VolumeSteps;
  /**
   * Its media controls as flags, or null before it says: they change as something starts,
   * pauses or stops playing, and stay for a paused item while the box sleeps.
   */
  readonly controls: number | null;
  /** Whether it has closed, on either side. */
  readonly closed: boolean;
  /** Something it says changed: its power, its volume steps or its controls. */
  on(event: 'change', listener: () => void): this;
  /** Either side closed it, or the box stopped answering. Not emitted after `close()`. */
  on(event: 'close', listener: () => void): this;
  off(event: 'change' | 'close', listener: () => void): this;
  wake(): Promise<void>;
  sleep(): Promise<void>;
  volumeUp(): Promise<void>;
  volumeDown(): Promise<void>;
  close(): void;
}

/** What the box says of its player, as it reports it. */
export type PlayerState = 'playing' | 'paused' | 'stopped' | 'seeking' | 'unknown';

/** What the box says is playing, its words empty where it says none. */
export interface Playing {
  readonly state: PlayerState;
  /** The playback rate, where the box gives one: 1 while playing, 0 while paused. */
  readonly rate?: number;
  /** The app that plays: its bundle id and its name. */
  readonly app: { readonly id: string; readonly name: string } | null;
  readonly title: string;
  readonly artist: string;
  readonly album: string;
  readonly series: string;
  readonly season?: number;
  readonly episode?: number;
  readonly contentId?: string;
  readonly uniqueId?: string;
  readonly kind?: 'music' | 'audio' | 'video';
  /** Its length, in seconds. */
  readonly duration?: number;
  /** Where it was, in seconds, at `positionAt`, in ms since 1970. */
  readonly position?: number;
  readonly positionAt?: number;
  /**
   * Whether it's a live stream, such as a radio station: its position then counts the stream
   * from when it started, across its songs, rather than the item.
   */
  readonly live?: boolean;
  /** Whether it says the item has a picture, and the picture's id. */
  readonly artwork?: boolean;
  readonly artworkId?: string;
}

/** A playback command, with a position in seconds for a seek. */
export type PlayerRequest =
  | [command: 'play' | 'pause' | 'stop' | 'next' | 'previous']
  | [command: 'seek', position: number];

export type PlayerCommand = PlayerRequest[0];

/** Why a player closed: either side ended it, or the box ended it on going to sleep. */
export type PlayerClose = 'closed' | 'sleep';

/** The playing item's picture. */
export interface Picture {
  type: 'image/jpeg' | 'image/png' | 'image/webp';
  data: Uint8Array;
}

/** A connection to one box's player, MRP over AirPlay: what plays, playback and volume. */
export interface Player {
  /** Whether it has closed, on either side. */
  readonly closed: boolean;
  /** Whether it's on, as the box tells each session. */
  readonly power: Power;
  /**
   * What plays. A HomePod's is what it means: a new item has no times until it says its own, a
   * paused item's position is where it paused, and a skip doesn't pass through a short pause.
   */
  readonly playing: Playing;
  /**
   * Its volume from 0 to 100, where the box knows one, as a HomePod does; null before it says,
   * or where its sound goes somewhere it can't read, as an Apple TV's to a TV over HDMI.
   */
  readonly volume: number | null;
  /**
   * The AirPlay session it plays in: an id every box in that session reports alike, so boxes
   * with the same `group` play one stream. A box an iPhone plays to has one, even alone; a
   * HomePod leading others has its session's. Null where nothing plays to it over AirPlay and it
   * leads no other box. Checked on HomePods; an Apple TV sending its sound to speakers is not.
   */
  readonly group: string | null;
  /** Something it says changed. */
  on(event: 'change', listener: () => void): this;
  /** Either side closed it, or the box ended it on going to sleep. Not emitted after `close()`. */
  on(event: 'close', listener: (reason: PlayerClose) => void): this;
  off(event: 'change', listener: () => void): this;
  off(event: 'close', listener: (reason: PlayerClose) => void): this;
  /** Whether the app that plays takes the command now, where it says. */
  can(command: PlayerCommand): 'yes' | 'no' | 'unknown';
  /** @throws Refused where the playing app turns it down, Unreachable or Closed */
  send(...request: PlayerRequest): Promise<void>;
  /**
   * Set its volume, from 0 to 100; `volume` follows once the box says it changed.
   * @throws Refused where the box takes no level now, Unreachable or Closed
   */
  setVolume(level: number): Promise<void>;
  /**
   * The playing item's picture at about `size` px (600 by default), or null where it has none. Its
   * bytes are its own.
   */
  picture(size?: number): Promise<Picture | null>;
  /**
   * Ask this output to leave its AirPlay session, as the sender's speaker picker does, while the
   * others in `group` play on. The promise resolves when the box acknowledges the request. Watch `group` to see whether it leaves. A HomePod in a playing session reported
   * power off, then `group` null about 9 s after the request, then power on. A HomePod in a paused
   * session reported power off for about 8 s and stayed in the group.
   * A box that doesn't answer in 5 s throws `Unreachable`, and may leave anyway.
   * Pause, play and skip reach the whole session.
   * @throws Refused where it plays in no AirPlay session, doesn't say its own output, or turns it
   * down, Unreachable or Closed
   */
  leaveGroup(): Promise<void>;
  close(): void;
}
