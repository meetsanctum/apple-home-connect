/**
 * A box's volume over MRP: the output its level belongs to, whether that output takes a level,
 * and the level. A HomePod's own speaker takes one. An Apple TV whose sound goes to a TV over
 * HDMI passes volume up and down on and never learns a level, so it says it takes none.
 */
import { MessageType } from './messages.js';
import type { ProtocolMessage, VolumeControlAvailabilityMessage } from './types.js';

/** Volume capabilities that take a level: 2 a level, 3 a level and steps. */
const LEVEL_CAPABILITIES = new Set([2, 3]);

/** The longest output id kept; a box's are UUIDs. */
const MAX_OUTPUT_ID = 256;

/** A box's level, 0 to 1, as 0 to 100 to one decimal, or undefined where it isn't one. */
function levelOf(volume: unknown): number | undefined {
  if (typeof volume !== 'number' || !Number.isFinite(volume) || volume < 0 || volume > 1) return undefined;
  return Math.round(volume * 1000) / 10;
}

interface VolumeQuery {
  output: string;
}

export class VolumeState {
  /** The output whose level this follows: the box's own, from its DeviceInfo. */
  private output?: string;
  private available?: boolean;
  private capabilities?: number;
  private query?: VolumeQuery;
  /** Its level from 0 to 100, or null before the box says one or where it takes none. */
  level: number | null = null;

  constructor(private readonly homePod = false) {}

  /** Whether the box's output takes a level now. */
  get takesLevel(): boolean {
    return this.output !== undefined && this.available === true &&
      this.capabilities !== undefined && LEVEL_CAPABILITIES.has(this.capabilities);
  }

  /** The output a level is set for, where it takes one. */
  get settable(): string | undefined {
    return this.takesLevel ? this.output : undefined;
  }

  /** Apply one message from the box; true where `level` changed. */
  update(message: ProtocolMessage): boolean {
    const before = this.level;
    switch (message.type) {
      case MessageType.DeviceInfo:
      case MessageType.DeviceInfoUpdate: {
        const info = message['.deviceInfoMessage'];
        // A HomePod in a stereo pair names the pair as a cluster; its volume is the pair's.
        const output = info?.clusterID || info?.deviceUID;
        if (typeof output === 'string' && output.length > 0 && output.length <= MAX_OUTPUT_ID && output !== this.output) {
          this.output = output;
          this.level = null;
          this.query = undefined;
        }
        break;
      }
      case MessageType.VolumeControlAvailability:
        // Pushed without fields, it says nothing is known of the output's volume.
        this.capabilitiesOf(message['.volumeControlAvailabilityMessage'] ?? null);
        break;
      case MessageType.GetVolumeControlCapabilitiesResult:
        this.capabilitiesOf(message['.getVolumeControlCapabilitiesResultMessage']?.capabilities);
        break;
      case MessageType.VolumeControlCapabilitiesDidChange: {
        const change = message['.volumeControlCapabilitiesDidChangeMessage'];
        if (change?.outputDeviceUID !== undefined && change.outputDeviceUID === this.output) this.capabilitiesOf(change.capabilities);
        break;
      }
      case MessageType.VolumeDidChange: {
        const change = message['.volumeDidChangeMessage'];
        const level = levelOf(change?.volume);
        if (level !== undefined && change?.outputDeviceUID === this.output && this.takesLevel) this.level = level;
        break;
      }
    }
    // An output that stops taking a level, as when headphones take over, leaves none to show.
    if (!this.takesLevel) {
      this.level = null;
      this.query = undefined;
    }
    return this.level !== before;
  }

  private capabilitiesOf(capabilities: VolumeControlAvailabilityMessage | null | undefined): void {
    if (capabilities === null) {
      this.available = this.capabilities = undefined;
      return;
    }
    if (typeof capabilities?.volumeControlAvailable === 'boolean') this.available = capabilities.volumeControlAvailable;
    if (typeof capabilities?.volumeCapabilities === 'number') this.capabilities = capabilities.volumeCapabilities;
  }

  /**
   * The query for an output that takes a level, whose level isn't known, and that hasn't been
   * asked already. Losing volume control invalidates the query even if the output stays the same.
   */
  toAsk(): VolumeQuery | undefined {
    const output = this.settable;
    if (this.query || this.level !== null || output === undefined) return undefined;
    this.query = { output };
    return this.query;
  }

  isCurrent(query: VolumeQuery): boolean {
    return query === this.query;
  }

  /**
   * The box's answer to the query; true where `level` changed. An Apple TV can answer with an
   * explicit 0 for an output it doesn't know. A change the box sends meanwhile wins.
   */
  answered(query: VolumeQuery, volume: unknown): boolean {
    const level = levelOf(volume);
    if (!this.isCurrent(query) || this.level !== null || level === undefined || (volume === 0 && !this.homePod)) return false;
    this.level = level;
    return true;
  }

  /** The box didn't answer: the next message may ask again. */
  failed(query: VolumeQuery): void {
    if (this.isCurrent(query)) this.query = undefined;
  }
}
