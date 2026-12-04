/** The long-term keys a pairing leaves, as callers keep them, and the client id they imply. */
import { createHash } from 'node:crypto';
import type { HAPCredentials } from './auth/types.js';

export type PairingService = 'airplay' | 'companion';

/**
 * What a pairing leaves for later connections, in hex: this client's id and Ed25519 key pair,
 * and the box's id and public key. Keep them secret: they let anyone act as this client.
 */
export interface Keys<Service extends PairingService = PairingService> {
  readonly service: Service;
  clientId: string;
  /** This client's private key, as its 32-byte seed. */
  clientLTSK: string;
  clientLTPK: string;
  serverLTPK: string;
  serverId: string;
}

/** Keys as a connection takes them: with their service, or without, as saved before it was added. */
export type SavedKeys<Service extends PairingService = PairingService> = Omit<Keys<Service>, 'service'> & {
  readonly service?: Service;
};

const key32 = /^[0-9a-f]{64}$/i;

/** Keys as the protocol layers take them. @throws TypeError where a field is missing or not 32 bytes of hex. */
export function credentialsOf(keys: SavedKeys, service: PairingService): HAPCredentials {
  if (keys?.service !== undefined && keys.service !== service) throw new TypeError(`Keys: expected ${service} pairing keys`);
  for (const field of ['clientLTSK', 'clientLTPK', 'serverLTPK'] as const) {
    if (typeof keys?.[field] !== 'string' || !key32.test(keys[field])) throw new TypeError(`Keys: ${field} must be 32 bytes of hex`);
  }
  for (const field of ['clientId', 'serverId'] as const) {
    if (typeof keys[field] !== 'string' || keys[field].length === 0 || keys[field].length > 256) {
      throw new TypeError(`Keys: ${field} must be a non-empty string`);
    }
  }
  return {
    clientId: keys.clientId,
    clientLTSK: Buffer.from(keys.clientLTSK, 'hex'),
    clientLTPK: Buffer.from(keys.clientLTPK, 'hex'),
    serverLTPK: Buffer.from(keys.serverLTPK, 'hex'),
    serverId: keys.serverId,
  };
}

/** The protocol layers' keys as callers keep them. */
export function keysOf<Service extends PairingService>(credentials: HAPCredentials, service: Service): Keys<Service> {
  return {
    service,
    clientId: credentials.clientId,
    clientLTSK: credentials.clientLTSK.toString('hex'),
    clientLTPK: credentials.clientLTPK.toString('hex'),
    serverLTPK: credentials.serverLTPK.toString('hex'),
    serverId: credentials.serverId,
  };
}

/**
 * The id a client gives a box in Companion's `_systemInfo`, as a MAC address. A box sends a
 * client's events only to its newest session with an id, so clients that share one take each
 * other's events and leave the older sessions deaf. This one comes from the pairing's client id:
 * no other client has it, and it stays the same across restarts.
 */
export function clientDeviceIdOf(keys: Pick<SavedKeys, 'clientId'>): string {
  const id = createHash('sha256').update(keys.clientId).digest();
  // A locally administered, unicast address.
  id[0] = (id[0]! & 0xfc) | 0x02;
  return [...id.subarray(0, 6)].map(byte => byte.toString(16).padStart(2, '0').toUpperCase()).join(':');
}
