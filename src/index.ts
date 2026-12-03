/** Public entry point: the protocol layers kept from node-appletv-remote 0.5.0. */
export { PairSetup } from './auth/pair-setup.js';
export type { HAPCredentials } from './auth/types.js';
export { CompanionPairSetup } from './companion/pair-setup.js';
export { CompanionConnection } from './companion/connection.js';
export { opackEncode, opackDecode, OpackFloat } from './companion/opack.js';
export type { OpackValue, OpackDict } from './companion/opack.js';
export { AirPlayConnection } from './connection.js';
export { NowPlayingInfo, PlaybackState, MediaType, MediaSubType } from './now-playing-info.js';
export { SupportedCommand, Command } from './supported-command.js';
