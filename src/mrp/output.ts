/** A box's own output as its DeviceInfo names it, shared by its volume and its AirPlay session. */
import type { DeviceInfoMessage } from './types.js';

/** The longest id kept; a box's are UUIDs, a group's a UUID or two joined. */
export const MAX_ID = 256;

/** A string id within the limit, else undefined. */
export const idOf = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 && value.length <= MAX_ID ? value : undefined;

/** Its own output: a stereo pair's cluster, which both HomePods in it name, else its own device. */
export const outputOf = (info: DeviceInfoMessage | undefined): string | undefined =>
  idOf(info?.clusterID) ?? idOf(info?.deviceUID);
