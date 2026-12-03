/** The public shapes: where a box is, the options every call takes, and what each call returns. */
import type { Logger } from './logger.js';
import type { Recorder } from './record.js';
import type { Keys } from './keys.js';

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
  /** Takes every message on the connection, decrypted, for recording a session. */
  recorder?: Recorder;
}

/** A pairing whose code is on the box's screen. */
export interface Pairing {
  /**
   * Finishes it with the code, which closes it either way.
   * @throws WrongCode, CodeExpired, Unreachable, Refused or ProtocolError
   */
  finish(code: string): Promise<Keys>;
  /** Ends it without a code; the box takes the code off its screen. */
  close(): void;
}

/** Whether the box says it's on. */
export type Power = 'on' | 'off' | 'unknown';

/** Whether the box takes volume up and down. */
export type VolumeSteps = 'available' | 'unavailable' | 'unknown';

/** Options for a Companion link. */
export interface LinkOptions extends Options {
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
  state: PlayerState;
  /** The playback rate, where the box gives one: 1 while playing, 0 while paused. */
  rate?: number;
  /** The app that plays: its bundle id and its name. */
  app: { id: string; name: string } | null;
  title: string;
  artist: string;
  album: string;
  series: string;
  season?: number;
  episode?: number;
  contentId?: string;
  uniqueId?: string;
  kind?: 'music' | 'audio' | 'video';
  /** Its length, in seconds. */
  duration?: number;
  /** Where it was, in seconds, at `positionAt`, in ms since 1970. */
  position?: number;
  positionAt?: number;
  /** Whether it says the item has a picture, and the picture's id. */
  artwork?: boolean;
  artworkId?: string;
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

/** A connection to one box's player, MRP over AirPlay: what plays, and playback. */
export interface Player {
  /** Whether it's on, as the box tells each session. */
  readonly power: Power;
  readonly playing: Playing;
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
  /** The playing item's picture at about `size` px (600 by default), or null where it has none. */
  picture(size?: number): Promise<Picture | null>;
  close(): void;
}
