/** Player-scoped MRP snapshots with field-presence semantics. */
import { NowPlayingInfo, PlaybackState } from '../now-playing-info.js';
import { SupportedCommand } from '../supported-command.js';
import { MessageType } from './messages.js';
import { MAX_CLIENTS, MAX_PACKED_INFO, MAX_PLAYERS, MAX_QUEUE_ITEMS, MAX_TEXT } from '../limits.js';

type Payload = Record<string, any>;
interface Player {
  /** Only the SetState fields snapshot() reads (playbackState, displayName); never queue/artwork payloads. */
  state: Payload;
  direct: Payload;
  /** A direct now-playing payload had fields, even when all of them are intentionally unnormalized. */
  hasDirectMetadata?: boolean;
  hasPlaybackRateSincePause?: boolean;
  items: Payload[];
  location: number;
  /** A SetState carried state (see carriesState); identity/commands alone do not set it. */
  hasState?: boolean;
  commands?: SupportedCommand[];
}
interface Client {
  info: Payload;
  players: Map<string, Player>;
  active?: string | null;
  commands?: SupportedCommand[];
}
/** Player identifier MRP implies when a playerPath omits one. */
export const DEFAULT_PLAYER = 'MediaRemote-DefaultPlayer';
/** Bundle key for a client without a bundle identifier; the empty now-playing client (idle TV) is modeled this way. */
const EMPTY_CLIENT = '';

/** SetState evidence of player state: playback state (even unknown), a queue (even empty), or direct now-playing fields. */
export function carriesState(setState: Payload): boolean {
  return typeof setState.playbackState === 'number' || setState.playbackQueue !== undefined ||
    Object.keys(setState.nowPlayingInfo ?? {}).length > 0;
}

/**
 * Retain only fields that feed the normalized snapshot; opaque metadata must not pin a frame,
 * and text is cut to MAX_TEXT, since the counts alone don't bound what a box can make this keep.
 */
function retain(fields: Payload, names: readonly string[]): Payload {
  const retained: Payload = {};
  for (const name of names) {
    if (!Object.prototype.hasOwnProperty.call(fields, name)) continue;
    const value = fields[name];
    retained[name] = cut(value);
  }
  return retained;
}

/** A string from the box, cut to MAX_TEXT; anything else as it is. */
function cut<T>(value: T): T {
  return (typeof value === 'string' && value.length > MAX_TEXT ? value.slice(0, MAX_TEXT) : value) as T;
}

/** What the snapshot reads of a client. */
const CLIENT_FIELDS = ['bundleIdentifier', 'displayName'] as const;

/** Items with packed now-playing info kept across all players: at most 512 KiB. */
const MAX_PACKED_ITEMS = 8;

/**
 * Fields both an item's metadata and direct now-playing info carry; a later update of either
 * replaces the other's. `isAlwaysLive` marks a live stream, such as a radio station, whose elapsed
 * time counts the stream rather than the song.
 */
const SHARED_FIELDS = ['title', 'duration', 'elapsedTime', 'playbackRate', 'isAlwaysLive'] as const;
const DIRECT_FIELDS = [...SHARED_FIELDS, 'artist', 'album', 'repeatMode', 'shuffleMode', 'timestamp', 'uniqueIdentifier'] as const;
const SNAPSHOT_FIELDS = [...SHARED_FIELDS, 'genre', 'contentIdentifier',
  'iTunesStoreIdentifier', 'iTunesStoreSubscriptionIdentifier', 'iTunesStoreArtistIdentifier',
  'iTunesStoreAlbumIdentifier', 'seriesName', 'mediaType', 'mediaSubType', 'seasonNumber', 'episodeNumber',
  'artworkAvailable', 'artworkIdentifier'] as const;
const METADATA_FIELDS = [...SNAPSHOT_FIELDS, 'trackArtistName', 'albumArtistName', 'albumName', 'elapsedTimeTimestamp'] as const;

/** A protobuf integer has a stable track identity only if its decoded form is lossless. */
function stableIdentifier(value: unknown): string | undefined {
  if (typeof value === 'string' || typeof value === 'bigint') return String(value);
  if (typeof value === 'number') return Number.isSafeInteger(value) ? String(value) : undefined;
  if (value && typeof value === 'object' && 'toString' in value && typeof value.toString === 'function') {
    const text = value.toString();
    return /^-?\d+$/.test(text) ? text : undefined;
  }
  return undefined;
}

/** Keeps inactive-player updates separate until the device selects that client/player. */
export class PlayerState {
  private clients = new Map<string, Client>();
  private activeClient?: string;
  private selected = false;
  private routed = false;
  // Only the item at a player's queue location can appear in a snapshot.
  private packedInfo = new Map<Player, Uint8Array>();

  private retainPacked(player: Player, metadata: Payload | undefined, active: boolean): void {
    if (!metadata || !Object.prototype.hasOwnProperty.call(metadata, 'nowPlayingInfoData')) return;
    // A replacement clears the old value even where it isn't kept.
    this.packedInfo.delete(player);
    const data: unknown = metadata.nowPlayingInfoData;
    if (!(data instanceof Uint8Array) || data.byteLength > MAX_PACKED_INFO) return;
    if (this.packedInfo.size >= MAX_PACKED_ITEMS) {
      if (!active) return;
      this.packedInfo.delete(this.packedInfo.keys().next().value!);
    }
    // A copy of only these bytes, so they don't hold the whole frame they came in.
    this.packedInfo.set(player, Uint8Array.prototype.slice.call(data));
  }

  /** Current active-player commands; undefined means no advertisement has arrived. */
  get commands(): SupportedCommand[] | undefined {
    const client = this.activeClient === undefined ? undefined : this.clients.get(this.activeClient);
    const player = client?.active === null ? undefined : client?.players.get(client.active ?? DEFAULT_PLAYER);
    if (!player?.commands) return client?.commands;
    return [...player.commands, ...(client?.commands ?? []).filter(cmd => !player.commands!.some(p => p.command === cmd.command))];
  }

  /** A SetNowPlayingClient/SetNowPlayingPlayer routing selection chose the current client (not the legacy first-state fallback). */
  get routingSelected(): boolean {
    return this.routed;
  }

  /**
   * Cache bypass requires a device routing selection, not the legacy first-state fallback.
   * A selected empty client (idle TV) with no selected player is itself a definitive nothing-playing snapshot.
   */
  get hasSelectedSnapshot(): boolean {
    return this.routed && (this.hasSnapshot ||
      (this.activeClient === EMPTY_CLIENT && this.clients.get(EMPTY_CLIENT)?.active === undefined));
  }

  /** Received state for the model's current player (also the legacy first-state fallback). Identity/commands alone are not state. */
  get hasSnapshot(): boolean {
    const client = this.activeClient === undefined ? undefined : this.clients.get(this.activeClient);
    const player = client?.active === null ? undefined : client?.players.get(client.active ?? DEFAULT_PLAYER);
    return player?.hasState === true;
  }

  /** Fresh normalized snapshot without position extrapolation. */
  snapshot(): NowPlayingInfo {
    const client = this.activeClient === undefined ? undefined : this.clients.get(this.activeClient);
    const identifier = client?.active ?? DEFAULT_PLAYER;
    const player = client?.active === null ? undefined : client?.players.get(identifier);
    const metadata = player?.items[player.location]?.metadata;
    const normalized: Payload = {};
    if (metadata) {
      for (const field of SNAPSHOT_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(metadata, field)) normalized[field] = metadata[field];
      }
      normalized.nowPlayingInfoData = this.packedInfo.get(player!);
      if (Object.prototype.hasOwnProperty.call(metadata, 'trackArtistName')) normalized.artist = metadata.trackArtistName;
      else if (Object.prototype.hasOwnProperty.call(metadata, 'albumArtistName')) normalized.artist = metadata.albumArtistName;
      if (Object.prototype.hasOwnProperty.call(metadata, 'albumName')) normalized.album = metadata.albumName;
      if (Object.prototype.hasOwnProperty.call(metadata, 'elapsedTimeTimestamp')) normalized.timestamp = metadata.elapsedTimeTimestamp;
    }
    if (player?.direct) {
      for (const [field, value] of Object.entries(player.direct)) {
        if (field === 'repeatMode') normalized.repeatState = value;
        else if (field === 'shuffleMode') normalized.shuffleState = value;
        else normalized[field] = value;
      }
    }
    const info = normalized;
    return new NowPlayingInfo({ ...player?.state, displayName: client?.info.displayName ?? player?.state.displayName,
      playerPath: { client: client?.info, player: { identifier } },
      hasPlayback: Boolean(metadata || player?.hasDirectMetadata),
      hasPlaybackRateSincePause: player?.hasPlaybackRateSincePause,
    }, info);
  }

  /** Apply a state/metadata/lifecycle message; true when the active snapshot may have changed. */
  update(type: number, payload: Payload, reported?: { duration?: boolean }): boolean {
    const path = payload.playerPath ?? {};
    const clientInfo = payload.client ?? path.client ?? {};
    const bundle: string = cut(clientInfo.bundleIdentifier ?? EMPTY_CLIENT);
    let client = this.clients.get(bundle);
    // Removing a client this side never heard of changes nothing, and must not make room for it.
    if (!client && type === MessageType.RemoveClient) return false;
    if (!client) {
      // A box has a few apps that play; past the limit the oldest that isn't playing goes.
      if (this.clients.size >= MAX_CLIENTS) {
        const oldest = [...this.clients.keys()].find(each => each !== this.activeClient);
        if (oldest === undefined) return false;
        for (const player of this.clients.get(oldest)!.players.values()) this.packedInfo.delete(player);
        this.clients.delete(oldest);
      }
      client = { info: {}, players: new Map() };
      this.clients.set(bundle, client);
    }
    client.info = { ...client.info, ...retain(clientInfo, CLIENT_FIELDS) };
    const identifier: string = cut(path.player?.identifier ?? DEFAULT_PLAYER);
    if (type === MessageType.SetNowPlayingClient) {
      this.routed = true;
      this.selected = true;
      // An empty client is the EMPTY_CLIENT bundle, a normal active client with no players.
      this.activeClient = bundle;
      return true;
    }
    if (type === MessageType.RemoveClient) {
      for (const player of client.players.values()) this.packedInfo.delete(player);
      this.clients.delete(bundle);
      if (this.activeClient !== bundle) return false;
      this.activeClient = undefined;
      return true;
    }
    if (type === MessageType.SetNowPlayingPlayer) {
      client.active = cut(path.player?.identifier) || null;
      if (!this.selected) { this.activeClient = bundle; this.selected = true; }
      if (this.activeClient === bundle) this.routed = true;
      return this.activeClient === bundle;
    }
    if (type === MessageType.RemovePlayer) {
      const removed = client.players.get(identifier);
      if (removed) this.packedInfo.delete(removed);
      client.players.delete(identifier);
      if (client.active === identifier) client.active = null;
      return this.activeClient === bundle;
    }
    if (type === MessageType.SetDefaultSupportedCommands) {
      if (payload.supportedCommands) client.commands = SupportedCommand.fromList(payload.supportedCommands);
      return this.activeClient === bundle;
    }
    if (type === MessageType.UpdateClient) return this.activeClient === bundle;
    let player = client.players.get(identifier);
    if (!player) {
      if (client.players.size >= MAX_PLAYERS) {
        const oldest = [...client.players.keys()].find(each => each !== client!.active);
        if (oldest === undefined) return false;
        this.packedInfo.delete(client.players.get(oldest)!);
        client.players.delete(oldest);
      }
      player = { state: {}, direct: {}, items: [], location: 0 };
      client.players.set(identifier, player);
    }
    if (!this.selected) { this.activeClient = bundle; this.selected = true; client.active = identifier; }
    const active = this.activeClient === bundle && (client.active === undefined ? DEFAULT_PLAYER : client.active) === identifier;
    if (type === MessageType.SetState) {
      if (carriesState(payload)) player.hasState = true;
      // A rate given before a pause doesn't outlast it; one given while already paused stays.
      if (payload.playbackState === PlaybackState.Paused && player.state.playbackState !== PlaybackState.Paused) {
        player.hasPlaybackRateSincePause = false;
      }
      for (const field of ['playbackState', 'displayName']) {
        if (payload[field] !== undefined) player.state[field] = cut(payload[field]);
      }
      if (payload.playbackQueue !== undefined) {
        const previous = player.items[player.location];
        const live: unknown = player.direct.isAlwaysLive ?? previous?.metadata?.isAlwaysLive;
        // Keep only snapshot fields; opaque queue blobs and artwork must not be retained.
        let items: Payload[] = Array.isArray(payload.playbackQueue.contentItems) ? payload.playbackQueue.contentItems : [];
        let location: number = payload.playbackQueue.location ?? 0;
        // Past the limit only the item at the queue's location matters.
        if (items.length > MAX_QUEUE_ITEMS) {
          items = items[location] ? [items[location]!] : [];
          location = 0;
        }
        player.items = items.map((item: Payload) => ({
          identifier: item.identifier,
          metadata: item.metadata ? retain(item.metadata, METADATA_FIELDS) : undefined,
        }));
        player.location = location;
        const selected = player.items[location];
        if (reported && Object.hasOwn(selected?.metadata ?? {}, 'duration')) reported.duration = true;
        // A queue sent again for the same item, as with its picture, may leave the live flag out.
        if (selected?.identifier !== undefined && selected.identifier === previous?.identifier &&
          selected.metadata?.isAlwaysLive === undefined && typeof live === 'boolean') {
          selected.metadata = { ...selected.metadata, isAlwaysLive: live };
        }
        if (Number.isFinite(selected?.metadata?.playbackRate)) player.hasPlaybackRateSincePause = true;
        this.packedInfo.delete(player);
        this.retainPacked(player, items[location]?.metadata, active);
        // Replaced queues must not inherit metadata from a previous track.
        player.direct = {};
        player.hasDirectMetadata = false;
      }
      if (payload.nowPlayingInfo !== undefined) {
        const directPayload = payload.nowPlayingInfo;
        const fields = retain(directPayload, DIRECT_FIELDS);
        if (reported && Object.hasOwn(fields, 'duration')) reported.duration = true;
        const nextIdentifier = stableIdentifier(fields.uniqueIdentifier);
        const previousIdentifier = stableIdentifier(player.direct.uniqueIdentifier);
        const previousMetadata = payload.playbackQueue === undefined ? player.items[player.location]?.metadata : undefined;
        const previousTitle = player.direct.title ?? previousMetadata?.title;
        const hasDuration = Number.isFinite(fields.duration) && fields.duration > 0;
        if (nextIdentifier !== undefined && previousIdentifier !== undefined && nextIdentifier !== previousIdentifier) {
          player.direct = {};
          player.items = [];
          this.packedInfo.delete(player);
        } else if (nextIdentifier !== undefined && previousIdentifier === undefined &&
          (hasDuration || (fields.title !== undefined && previousTitle !== undefined && fields.title !== previousTitle))) {
          // A station names no item; a first id with a track length or new title can end the stream.
          delete player.direct.isAlwaysLive;
          if (previousMetadata) delete previousMetadata.isAlwaysLive;
        }
        player.direct = { ...player.direct, ...fields };
        if (Number.isFinite(fields.playbackRate)) player.hasPlaybackRateSincePause = true;
        if (Object.keys(directPayload).length > 0) player.hasDirectMetadata = true;
      }
      if (payload.supportedCommands) player.commands = SupportedCommand.fromList(payload.supportedCommands);
    } else if (type === MessageType.UpdateContentItem) {
      for (const item of payload.contentItems ?? []) {
        const existing = player.items.find(candidate => candidate.identifier === item.identifier);
        if (existing && item.metadata) {
          const changes = retain(item.metadata, METADATA_FIELDS);
          existing.metadata = { ...existing.metadata, ...changes };
          if (existing === player.items[player.location]) {
            if (reported && Object.hasOwn(changes, 'duration')) reported.duration = true;
            this.retainPacked(player, item.metadata, active);
            if (Number.isFinite(changes.playbackRate)) player.hasPlaybackRateSincePause = true;
            for (const field of SHARED_FIELDS) {
              if (Object.prototype.hasOwnProperty.call(changes, field)) delete player.direct[field];
            }
            if (Object.prototype.hasOwnProperty.call(changes, 'trackArtistName') || Object.prototype.hasOwnProperty.call(changes, 'albumArtistName')) delete player.direct.artist;
            if (Object.prototype.hasOwnProperty.call(changes, 'albumName')) delete player.direct.album;
            if (Object.prototype.hasOwnProperty.call(changes, 'elapsedTimeTimestamp')) delete player.direct.timestamp;
          }
        }
      }
    }
    return active;
  }
}
