/** A box's player over MRP: what plays, its power as each session hears it, playback and volume. */
import { EventEmitter } from 'node:events';
import { MRPMessage, MessageType, ConnectionState, MRP_ERROR_NO_NOW_PLAYING_CLIENT, PLAYER_STATE_FIELDS } from './messages.js';
import { PlayerState as PlayerModel, carriesState, DEFAULT_PLAYER } from './player-state.js';
import { MrpRefused, type MrpSession } from './session.js';
import { VolumeState } from './volume.js';
import { GroupState } from './group.js';
import { HomePodReports } from './homepod-reports.js';
import { nothingPlaying, pictureTypeOf, playingOf } from './playing.js';
import { Command } from '../supported-command.js';
import { NowPlayingInfo } from '../now-playing-info.js';
import { Closed, ProtocolError, Refused, Sleeping } from '../errors.js';
import type { ProtocolMessage } from './types.js';
import type { Picture, Player, PlayerClose, PlayerCommand, PlayerRequest, Playing, Power } from '../types.js';

/** Each command's MRP id. */
const COMMANDS: Record<PlayerCommand, Command> = {
  play: Command.Play,
  pause: Command.Pause,
  stop: Command.Stop,
  next: Command.NextTrack,
  previous: Command.PreviousTrack,
  seek: Command.SeekToPlaybackPosition,
};

/** The picture size a player asks for by default. */
const PICTURE_SIZE = 600;
/** The largest picture a player hands on. */
const MAX_PICTURE = 4 * 1024 * 1024;
/** How long the box has to send the playing item's picture or state. */
const QUEUE_TIMEOUT_MS = 10_000;
/** How many volume questions opening waits for: the first, and one for an output that changed. */
const START_VOLUME_ROUNDS = 2;

export interface PlayerClock {
  now(): number;
  at(time: number, listener: () => void): () => void;
}

const systemClock: PlayerClock = {
  now: () => Date.now(),
  at(time, listener) {
    const timer = setTimeout(listener, Math.max(0, time - Date.now()));
    timer.unref?.();
    return () => clearTimeout(timer);
  },
};

export class MrpPlayer extends EventEmitter implements Player {
  power: Power = 'unknown';
  playing: Playing = { ...nothingPlaying };
  private model = new PlayerModel();
  private readonly sound: VolumeState;
  private readonly airplay = new GroupState();
  /** The question for the box's level, while one is open. */
  private asking?: { done?: Promise<void> };
  /** How many volume questions have ended, answered or not: opening waits for the first two. */
  private volumeRounds = 0;
  private info = new NowPlayingInfo({ hasPlayback: false }, {});
  /** What a HomePod's reports mean; null for an Apple TV, whose reports say it as it is. */
  private readonly reports: HomePodReports | null;
  /** When to read a HomePod's report again. */
  private cancelRecheck?: () => void;
  private ended: PlayerClose | null = null;

  constructor(private readonly session: MrpSession, homePod = false, private readonly clock = systemClock) {
    super();
    this.sound = new VolumeState(homePod);
    this.reports = homePod ? new HomePodReports() : null;
    session.on('message', (message: ProtocolMessage, heardAt: number) => this.onMessage(message, heardAt));
    session.on('close', () => this.end('closed'));
  }

  /**
   * Hand over the session once it has said what plays.
   * @throws Sleeping where the box went to sleep meanwhile, Unreachable, Closed
   */
  async start(): Promise<void> {
    try {
      await this.session.start();
      await this.fetchPlaying();
      // A box that takes a level says it only as it changes, so the first comes from asking. Its
      // output may change once while that's open, as a pair's does; a box that keeps changing it
      // opens without a level, which comes with a change once one is answered.
      while (this.asking && this.volumeRounds < START_VOLUME_ROUNDS) await this.asking.done;
    } catch (error) {
      if (this.ended === 'sleep') throw new Sleeping('The box went to sleep while the player was opening', { cause: error });
      throw error;
    }
    if (this.ended === 'sleep') throw new Sleeping('The box went to sleep while the player was opening');
    if (this.ended) throw new Closed('The player closed while opening');
  }

  /**
   * What plays, from the routing the box pushed or else from a queue request; a box with no app
   * playing answers that with an error, which says nothing plays.
   */
  private async fetchPlaying(): Promise<void> {
    if (this.model.hasSelectedSnapshot) return;
    let reply: ProtocolMessage;
    try {
      reply = await this.session.request(MRPMessage.playbackQueueRequest(), MessageType.SetState, { timeoutMs: QUEUE_TIMEOUT_MS });
    } catch (error) {
      if (error instanceof MrpRefused && error.errorCode === MRP_ERROR_NO_NOW_PLAYING_CLIENT) return;
      throw error;
    }
    if (this.model.routingSelected) return;
    const state = reply['.setStateMessage'];
    const path = state?.playerPath;
    const matches = this.info.appBundleIdentifier === (path?.client?.bundleIdentifier ?? '') &&
      this.info.playerIdentifier === (path?.player?.identifier ?? DEFAULT_PLAYER);
    if (!(state && carriesState(state) && matches && this.model.hasSnapshot)) {
      throw new ProtocolError("The box's answer says nothing of its player");
    }
  }

  private onMessage(message: ProtocolMessage, heardAt: number): void {
    if (this.ended) return;
    const type = message.type;
    if (type === MessageType.SetConnectionState && message['.setConnectionStateMessage']?.state === ConnectionState.Disconnected) {
      this.end('sleep');
      return;
    }
    let changed = false;
    // DeviceInfo says how many devices are awake behind it: none while the box sleeps.
    if (type === MessageType.DeviceInfo || type === MessageType.DeviceInfoUpdate) {
      const count = message['.deviceInfoMessage']?.logicalDeviceCount;
      if (typeof count === 'number') {
        const power: Power = count > 0 ? 'on' : 'off';
        if (power !== this.power) { this.power = power; changed = true; }
      }
    }
    const field = type === undefined ? undefined : PLAYER_STATE_FIELDS[type as keyof typeof PLAYER_STATE_FIELDS];
    const payload = field ? message[field] : undefined;
    const reported: { duration?: boolean } = {};
    if (payload && this.model.update(type!, payload as Record<string, unknown>, reported)) {
      this.info = this.model.snapshot();
      this.read(heardAt, reported.duration ?? false);
      changed = true;
    }
    if (this.sound.update(message)) changed = true;
    if (this.airplay.update(message)) changed = true;
    this.askVolume();
    if (changed) this.emit('change');
  }

  /** What plays, from the latest report: a HomePod's as it means it. */
  private read(now = this.clock.now(), reportedDuration = false): void {
    const said = playingOf(this.info);
    if (!this.reports) {
      this.playing = said;
      return;
    }
    this.cancelRecheck?.();
    this.cancelRecheck = undefined;
    const { playing, recheckAt } = this.reports.read(said, now, reportedDuration);
    this.playing = playing;
    if (recheckAt === undefined) return;
    this.cancelRecheck = this.clock.at(recheckAt, () => {
      this.cancelRecheck = undefined;
      if (this.ended) return;
      const was = this.playing;
      this.read();
      if (JSON.stringify(this.playing) !== JSON.stringify(was)) this.session.notify(() => this.emit('change'));
    });
  }

  /** Whether it has closed, on either side. */
  get closed(): boolean {
    return this.ended !== null;
  }

  get volume(): number | null {
    return this.sound.level;
  }

  get group(): string | null {
    return this.airplay.group;
  }

  async leaveGroup(): Promise<void> {
    if (this.ended) throw new Closed('The player is closed');
    if (this.airplay.group === null) throw new Refused('The box plays in no AirPlay session');
    const device = this.airplay.device;
    if (device === undefined) throw new Refused('The box did not report a usable AirPlay output ID');
    try {
      await this.session.request(MRPMessage.leaveOutputContext(device), undefined);
    } catch (error) {
      if (error instanceof MrpRefused) throw new Refused(`The box refused to leave its AirPlay session: error ${error.errorCode}`, { cause: error });
      throw error;
    }
  }

  /** Ask for the box's level, where it takes one that isn't known. */
  private askVolume(): void {
    if (this.asking || this.ended) return;
    const query = this.sound.toAsk();
    if (!query) return;
    const pending: { done?: Promise<void> } = {};
    this.asking = pending;
    let failed = false;
    pending.done = this.session.request(MRPMessage.getVolume(query.output), MessageType.GetVolumeResult).then(
      reply => {
        if (!this.ended && this.sound.answered(query, reply['.getVolumeResultMessage']?.volume)) {
          this.session.notify(() => this.emit('change'));
        }
      },
      () => { failed = true; },
    ).finally(() => {
      this.volumeRounds++;
      this.asking = undefined;
      // Coalesce changes during the request into one query for the latest output, if needed.
      if (!this.sound.isCurrent(query)) this.askVolume();
      else if (failed) this.sound.failed(query);
    });
  }

  async setVolume(level: number): Promise<void> {
    if (this.ended) throw new Closed('The player is closed');
    if (!(Number.isFinite(level) && level >= 0 && level <= 100)) throw new RangeError('A volume is from 0 to 100');
    const output = this.sound.settable;
    if (output === undefined) throw new Refused('The box takes no volume level now');
    await this.session.send(MRPMessage.setVolume(output, level / 100));
  }

  can(command: PlayerCommand): 'yes' | 'no' | 'unknown' {
    const said = this.model.commands;
    if (!said) return 'unknown';
    return said.find(each => each.command === COMMANDS[command])?.enabled ? 'yes' : 'no';
  }

  async send(...[command, position]: PlayerRequest): Promise<void> {
    if (this.ended) throw new Closed('The player is closed');
    if (command === 'seek' && !(Number.isFinite(position) && position! >= 0)) throw new RangeError('A seek needs a position of 0 s or more');
    const message = MRPMessage.sendCommand(COMMANDS[command], command === 'seek' ? { playbackPosition: position } : undefined);
    const reply = await this.session.request(message, undefined);
    // An absent result or field means no error.
    const result = reply['.sendCommandResultMessage'];
    const sendError = result?.sendError ?? 0;
    if (sendError !== 0) throw new Refused(`The box refused ${command}: error ${sendError}, status ${result?.handlerReturnStatus ?? 0}`);
  }

  async picture(size = PICTURE_SIZE): Promise<Picture | null> {
    if (this.ended) throw new Closed('The player is closed');
    if (!(Number.isInteger(size) && size > 0 && size <= 4096)) throw new RangeError('A picture size is a whole number of pixels up to 4096');
    let reply: ProtocolMessage;
    try {
      reply = await this.session.request(
        MRPMessage.playbackQueueRequest({ artworkWidth: size, artworkHeight: size }),
        MessageType.SetState,
        { timeoutMs: QUEUE_TIMEOUT_MS, publishReply: false },
      );
    } catch (error) {
      if (error instanceof MrpRefused && error.errorCode === MRP_ERROR_NO_NOW_PLAYING_CLIENT) return null;
      throw error;
    }
    const item = reply['.setStateMessage']?.playbackQueue?.contentItems?.[0];
    const data = item?.artworkData;
    if (!(data instanceof Uint8Array) || data.byteLength === 0 || data.byteLength > MAX_PICTURE) return null;
    const type = pictureTypeOf(data);
    // A copy of only the picture's bytes, so keeping it doesn't keep the whole reply.
    return type ? { type, data: Uint8Array.prototype.slice.call(data) } : null;
  }

  private end(reason: PlayerClose): void {
    if (this.ended) return;
    this.ended = reason;
    this.cancelRecheck?.();
    this.session.close();
    this.emit('close', reason);
  }

  close(): void {
    if (this.ended) return;
    this.ended = 'closed';
    this.cancelRecheck?.();
    this.session.close();
  }
}
