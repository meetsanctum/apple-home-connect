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

export class VolumeState {
  /** The output whose level this follows: the box's own, from its DeviceInfo. */
  private output?: string;
  private available?: boolean;
  private capabilities?: number;
  private asking = false;
  /** Its level from 0 to 100, or null before the box says one or where it takes none. */
  level: number | null = null;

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
      case MessageType.DeviceInfo: {
        const info = message['.deviceInfoMessage'];
        // A HomePod in a stereo pair names the pair as a cluster; its volume is the pair's.
        const output = info?.clusterID || info?.deviceUID;
        if (typeof output === 'string' && output.length <= MAX_OUTPUT_ID && output !== this.output) {
          this.output = output;
          this.level = null;
          this.asking = false;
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
      this.asking = false;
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
   * The output to ask for its level: one that takes a level, whose level isn't known, and that
   * isn't being asked already. A box says its level only as it changes, so it is asked once.
   */
  toAsk(): string | undefined {
    if (this.asking || this.level !== null || !this.takesLevel) return undefined;
    this.asking = true;
    return this.output;
  }

  /**
   * The box's answer for `output`; true where `level` changed. 0 isn't taken as a level: an Apple
   * TV answers 0 for an output it doesn't know, and did while AirPods were its output. A change
   * the box sends meanwhile wins.
   */
  answered(output: string, volume: unknown): boolean {
    const level = levelOf(volume);
    if (output !== this.output || !this.takesLevel || this.level !== null || level === undefined || level === 0) return false;
    this.level = level;
    return true;
  }

  /** The box didn't answer: the next message may ask again. */
  failed(output: string): void {
    if (output === this.output) this.asking = false;
  }
}
