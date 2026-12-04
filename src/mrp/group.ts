/**
 * The AirPlay session a box plays in, from its DeviceInfo. Speakers an iPhone plays to together
 * each report the session's group id, the same on every one, with AirPlay active and none of
 * them leading. A box on its own reports a group of its own with AirPlay inactive.
 */
import { MessageType } from './messages.js';
import type { ProtocolMessage } from './types.js';

/** The longest id kept; a box's are UUIDs, a group's a UUID or two joined. */
const MAX_ID = 256;

const idOf = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 && value.length <= MAX_ID ? value : undefined;

export class GroupState {
  /** The box's own output, the one leaving a session names. */
  device?: string;
  private groupId?: string;
  private airplay = false;
  /** The id of the AirPlay session it plays in, or null where it plays on its own. */
  get group(): string | null {
    return this.airplay ? this.groupId ?? null : null;
  }

  /** Apply one message from the box; true where `group` changed. */
  update(message: ProtocolMessage): boolean {
    if (message.type !== MessageType.DeviceInfo && message.type !== MessageType.DeviceInfoUpdate) return false;
    const info = message['.deviceInfoMessage'];
    if (!info) return false;
    const before = this.group;
    const full = message.type === MessageType.DeviceInfo;
    // An update carries what changed: a field it leaves out keeps its value.
    if (full || 'deviceUID' in info) this.device = idOf(info.deviceUID);
    if (full || 'groupUID' in info) this.groupId = idOf(info.groupUID);
    if (full || 'isAirplayActive' in info) this.airplay = info.isAirplayActive === true;
    return this.group !== before;
  }
}
