/**
 * The errors this library throws. Each says what happened in terms a caller can act on, and
 * keeps the lower-level error it came from as its `cause`.
 */

/** Base class for device and connection errors. */
export class AppleHomeError extends Error {
  override name = 'AppleHomeError';
}

/** The code didn't match the one the box showed. */
export class WrongCode extends AppleHomeError {
  override name = 'WrongCode';
}

/** The box took the code off its screen before it was entered; start the pairing again. */
export class CodeExpired extends AppleHomeError {
  override name = 'CodeExpired';
}

/** The box refused to pair at all, as its AirPlay or HomeKit access settings decide. */
export class NotAllowed extends AppleHomeError {
  override name = 'NotAllowed';
}

/**
 * The box no longer knows these keys, as it says, or its signature doesn't match the key it
 * paired with: it was reset, the pairing was removed on it, or another box answers. Pair again.
 *
 * `proven` says whether the box proved it's the one the keys were paired with before it refused
 * them. A TV refuses keys it doesn't know before it signs anything, so that refusal, like a
 * signature with another key, is unproven: anything on the network that answers at the box's
 * address can send it. Keep trying such a box, where it may come back, rather than giving up on it.
 */
export class PairingLost extends AppleHomeError {
  override name = 'PairingLost';
  /** Whether the box signed with the key it paired with before it refused these keys. */
  readonly proven: boolean;

  /** Unproven unless `proven` says otherwise. */
  constructor(message?: string, options?: ErrorOptions & { proven?: boolean }) {
    super(message, options);
    this.proven = options?.proven ?? false;
  }
}

/** The box couldn't be reached, didn't answer in time, or the connection to it dropped. */
export class Unreachable extends AppleHomeError {
  override name = 'Unreachable';
}

/** The box went to sleep while the connection was being set up. */
export class Sleeping extends AppleHomeError {
  override name = 'Sleeping';
}

/** The box answered a request with an error, such as a command the playing app won't take now. */
export class Refused extends AppleHomeError {
  override name = 'Refused';
}

/** The box sent something this library can't read or that breaks one of its limits. */
export class ProtocolError extends AppleHomeError {
  override name = 'ProtocolError';
}

/** The connection was closed on this side before the request finished. */
export class Closed extends AppleHomeError {
  override name = 'Closed';
}

const unreachableCodes = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'EHOSTUNREACH', 'EHOSTDOWN', 'ENETUNREACH',
  'ENETDOWN', 'ETIMEDOUT', 'EPIPE', 'EADDRNOTAVAIL',
  // A name that doesn't resolve, such as a `.local` name on a host without mDNS in its resolver.
  'ENOTFOUND', 'EAI_AGAIN',
]);

/**
 * A socket's error as Unreachable where it is one, Node's HTTP parser's as ProtocolError;
 * anything else as it came.
 */
export function fromSocketError(error: unknown): unknown {
  if (error instanceof AppleHomeError) return error;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code !== undefined && unreachableCodes.has(code)) {
    return new Unreachable(`${code}: the box can't be reached`, { cause: error });
  }
  if (code?.startsWith('HPE_')) return new ProtocolError(`${code}: the box's answer isn't HTTP`, { cause: error });
  return error;
}
