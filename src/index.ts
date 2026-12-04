/**
 * Pair with and control Apple TVs and HomePods on the local network: pairing with the code on a
 * TV's screen over AirPlay and Companion, a Companion link for a TV's power, volume steps and
 * media controls, and a player, MRP over AirPlay, for what plays, playback and volume. A HomePod
 * has only the player, which pairs afresh without a code on every connection.
 */
export { pairAirPlay, pairCompanion, connectCompanion, connectPlayer, connectHomePod } from './api.js';
export { clientDeviceIdOf, type Keys, type SavedKeys, type PairingService } from './keys.js';
export { kindOf, modelName, type BoxKind } from './models.js';
export {
  AppleHomeError, WrongCode, CodeExpired, NotAllowed, PairingLost, Unreachable, Sleeping, Refused, ProtocolError, Closed,
} from './errors.js';
export type { Logger } from './logger.js';
export { createRecording, scrub, toJson, fromJson, type Recorder, type Recorded, type Channel, type Json } from './record.js';
export { CONTROL as MEDIA_CONTROLS } from './companion/link.js';
export type {
  Endpoint, CompanionEndpoint, Options, ConnectionOptions, LinkOptions, Pairing, Link, Power, VolumeSteps, Player, PlayerState, Playing,
  PlayerRequest, PlayerCommand, PlayerClose, Picture,
} from './types.js';
