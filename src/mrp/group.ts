/**
 * The AirPlay session a box plays in, from its DeviceInfo, which a box sends whole each time,
 * as DeviceInfo or DeviceInfoUpdate. Speakers an iPhone plays to each report the session's group
 * id, the same on every one, with AirPlay active and none of them leading. Where a HomePod leads
 * the session, it reports that id as its own group, leading, with AirPlay inactive and the others
 * listed as grouped devices; they report its id with AirPlay active. A box on its own reports a
 * group of its own, leading no one, with AirPlay inactive.
 */
import { MessageType } from './messages.js';
import { idOf, outputOf } from './output.js';
import type { ProtocolMessage } from './types.js';

export class GroupState {
  /** The box's own output, the one leaving a session names. */
  device?: string;
  /** The id of the AirPlay session it plays in, or null where it plays in none. */
  group: string | null = null;

  /** Apply one message from the box; true where `group` changed. */
  update(message: ProtocolMessage): boolean {
    if (message.type !== MessageType.DeviceInfo && message.type !== MessageType.DeviceInfoUpdate) return false;
    const info = message['.deviceInfoMessage'];
    if (!info) return false;
    const before = this.group;
    this.device = outputOf(info);
    const leadsOthers = info.isGroupLeader === true && (info.groupedDevices?.length ?? 0) > 0;
    this.group = info.isAirplayActive === true || leadsOthers ? idOf(info.groupUID) ?? null : null;
    return this.group !== before;
  }
}
