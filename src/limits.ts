/**
 * How much the library takes from a box. A device on the network can pose as a box until it
 * proves its keys, so what arrives before that is held to a few kilobytes; after it, limits
 * still keep one connection from taking the whole process.
 */

/** A pairing or pair-verify message, which is a few hundred bytes on every box. */
export const MAX_PAIRING_MESSAGE = 16 * 1024;

/** Pairing frames held while a person reads the code off the screen. */
export const MAX_PAIRING_QUEUE_FRAMES = 8;
export const MAX_PAIRING_QUEUE_BYTES = 64 * 1024;

/** One Companion message once encrypted; the largest a TV sends is its list of apps. */
export const MAX_COMPANION_FRAME = 1024 * 1024;

/** Nesting in an OPACK value; Companion's go about four deep. */
export const MAX_OPACK_DEPTH = 64;

/** An RTSP or HTTP header section, and an RTSP body once encrypted. */
export const MAX_HTTP_HEADER = 64 * 1024;
export const MAX_RTSP_BODY = 1024 * 1024;

/** One DataStream frame on the MRP data channel; artwork is the largest. */
export const MAX_DATA_FRAME = 8 * 1024 * 1024;

/** Estimated JSON size at which a single recording entry is skipped. */
export const MAX_RECORDING_ENTRY = 16 * 1024 * 1024;

/** Now-playing clients and players kept, and queue items per player. */
export const MAX_CLIENTS = 32;
export const MAX_PLAYERS = 16;
export const MAX_QUEUE_ITEMS = 64;

/** The longest text kept from what a box says plays; titles run to a few hundred characters. */
export const MAX_TEXT = 4096;

/** An item's packed now-playing info kept; TVs send about 1 KB. */
export const MAX_PACKED_INFO = 64 * 1024;

/** The only TCP ports a box may name for its AirPlay event and data channels. */
export function isBoxPort(port: unknown): port is number {
  return typeof port === 'number' && Number.isInteger(port) && (port === 7000 || (port >= 49152 && port <= 65535));
}
