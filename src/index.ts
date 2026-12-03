/**
 * Pair with and control Apple TVs on the local network: pairing with the code on the screen
 * over AirPlay and Companion, a Companion link for power, volume steps and media controls, and
 * a player, MRP over AirPlay, for what plays and playback.
 */
export { pairAirPlay, pairCompanion, connectCompanion, connectPlayer } from './api.js';
export { clientDeviceIdOf, type Keys, type PairingService } from './keys.js';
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
