/**
 * The library's calls: pairing over AirPlay or Companion, a Companion link, an Apple TV's player,
 * and a HomePod's.
 */
import { randomUUID } from 'node:crypto';
import { AirPlayPairSetup } from './airplay/pair-setup.js';
import { AirPlaySession, type Access } from './airplay/session.js';
import { CompanionPairSetup } from './companion/pair-setup.js';
import { CompanionConnection } from './companion/connection.js';
import { CompanionLink } from './companion/link.js';
import { MrpSession } from './mrp/session.js';
import { MrpPlayer } from './mrp/player.js';
import { clientDeviceIdOf, credentialsOf, keysOf, type SavedKeys } from './keys.js';
import type { CompanionEndpoint, ConnectionOptions, Endpoint, Link, LinkOptions, Options, Pairing, Player } from './types.js';

/** What a client calls itself to a box where the caller gives no name. */
const DEFAULT_NAME = 'Apple Home Connect';
/** How often a link asks the box something it must answer. */
const CHECK_EVERY_MS = 60_000;

function checkEndpoint(endpoint: Endpoint): void {
  if (typeof endpoint?.address !== 'string' || endpoint.address === '') throw new TypeError('An endpoint needs an address');
  if (!Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535) throw new TypeError('An endpoint needs a TCP port');
}

/**
 * Ask a box to show a code for AirPlay pairing, on its AirPlay service; the code finishes it.
 * The keys it leaves open the player.
 * @throws NotAllowed where the box's AirPlay access setting allows no pairing from here, Refused, Unreachable
 */
export async function pairAirPlay(airplay: Endpoint, options: Options = {}): Promise<Pairing<'airplay'>> {
  checkEndpoint(airplay);
  const setup = new AirPlayPairSetup(airplay.address, airplay.port, options);
  try {
    await setup.start();
  } catch (error) {
    setup.destroy();
    throw error;
  }
  return {
    finish: async code => keysOf(await setup.finish(code), 'airplay'),
    close: () => setup.destroy(),
  };
}

/**
 * Ask a box to show a code for Companion pairing, on its Companion service; the code finishes
 * it. The keys it leaves open a link. A tvOS box lists the pairing under `name`.
 * @throws NotAllowed, Unreachable or ProtocolError
 */
export async function pairCompanion(companion: Endpoint, options: Options & { name?: string } = {}): Promise<Pairing<'companion'>> {
  checkEndpoint(companion);
  const setup = new CompanionPairSetup(companion.address, companion.port, { name: options.name ?? DEFAULT_NAME, logger: options.logger });
  try {
    await setup.start();
  } catch (error) {
    setup.destroy();
    throw error;
  }
  return {
    finish: async code => keysOf(await setup.finish(code), 'companion'),
    close: () => setup.destroy(),
  };
}

/**
 * Open a Companion link with keys from `pairCompanion`: the box's power, volume steps and media
 * controls, and its buttons.
 * @throws PairingLost where the box no longer knows the keys, Refused, Unreachable or ProtocolError
 */
export async function connectCompanion(companion: CompanionEndpoint, keys: SavedKeys<'companion'>, options: LinkOptions = {}): Promise<Link> {
  checkEndpoint(companion);
  const credentials = credentialsOf(keys, 'companion');
  const checkEveryMs = options.checkEveryMs ?? CHECK_EVERY_MS;
  if (!(Number.isInteger(checkEveryMs) && checkEveryMs >= 1000)) throw new RangeError('checkEveryMs is a whole number of milliseconds, 1000 or more');
  const connection = new CompanionConnection(companion.address, companion.port, credentials, options);
  const link = new CompanionLink(connection, checkEveryMs);
  try {
    await connection.connect();
    await link.start({
      clientId: credentials.clientId,
      clientDeviceId: options.clientDeviceId ?? clientDeviceIdOf(keys),
      name: companion.name,
      model: companion.model,
    });
  } catch (error) {
    link.close();
    throw error;
  }
  return link;
}

/**
 * Open a box's player, MRP over AirPlay, with keys from `pairAirPlay`: what plays, and playback.
 * @throws PairingLost, Refused, Sleeping where the box went to sleep as it opened, Unreachable or ProtocolError
 */
export async function connectPlayer(airplay: Endpoint, keys: SavedKeys<'airplay'>, options: ConnectionOptions & { name?: string } = {}): Promise<Player> {
  checkEndpoint(airplay);
  const credentials = credentialsOf(keys, 'airplay');
  return openPlayer(airplay, credentials, credentials.clientId, options);
}

/**
 * Open a HomePod's player, MRP over AirPlay: what plays, playback and its volume. A HomePod keeps
 * no pairing and has no screen for a code, so each connection pairs afresh without one, as the
 * Home app's speaker access allows. Transient pairing encrypts the connection without verifying
 * the HomePod's identity. Use a trusted endpoint on a trusted network.
 * @throws NotAllowed where its speaker access doesn't let this client in, Refused, Unreachable or ProtocolError
 */
export async function connectHomePod(airplay: Endpoint, options: ConnectionOptions & { name?: string } = {}): Promise<Player> {
  checkEndpoint(airplay);
  return openPlayer(airplay, 'transient', randomUUID(), options);
}

async function openPlayer(airplay: Endpoint, access: Access, clientId: string, options: ConnectionOptions & { name?: string }): Promise<Player> {
  const name = options.name ?? DEFAULT_NAME;
  const transport = new AirPlaySession(airplay.address, airplay.port, access, { name, logger: options.logger });
  const session = new MrpSession(transport, { clientId, name, logger: options.logger, recorder: options.recorder });
  const player = new MrpPlayer(session, access === 'transient');
  try {
    await transport.open();
    await player.start();
  } catch (error) {
    player.close();
    throw error;
  }
  return player;
}
