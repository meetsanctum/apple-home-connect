/** Opening TCP connections to a box. */
import { Socket } from 'node:net';
import { Closed, Unreachable, fromSocketError } from './errors.js';

/** How long a box has to accept a TCP connection. */
export const CONNECT_TIMEOUT_MS = 5000;

/**
 * Open a TCP socket to host:port with Nagle disabled. An optional signal cancels it.
 * @throws Unreachable on a refused, unreachable or slow connection, Closed when cancelled
 */
export function connectSocket(host: string, port: number, timeoutMs = CONNECT_TIMEOUT_MS, signal?: AbortSignal): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const sock = new Socket();
    const abort = (): void => { sock.destroy(); reject(new Closed('Closed while connecting')); };
    const cleanup = (): void => { sock.setTimeout(0); signal?.removeEventListener('abort', abort); };
    // Keep an error listener until the caller installs its own.
    sock.on('error', err => { cleanup(); reject(fromSocketError(err)); });
    sock.once('close', cleanup);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) { abort(); return; }
    sock.setNoDelay(true);
    sock.setTimeout(timeoutMs, () => sock.destroy(new Unreachable(`Connect to ${host}:${port} timed out`)));
    sock.connect({ host, port }, () => {
      cleanup();
      if (signal?.aborted) { abort(); return; }
      resolve(sock);
    });
  });
}

/**
 * Bracket an IPv6 literal for a URL authority or Host header; IPv4 and names pass through.
 * In URIs the zone separator is percent-encoded (`fe80::1%25en0`); Host headers keep it raw.
 */
export function hostForURL(host: string, encodeZone = true): string {
  return host.includes(':') ? `[${encodeZone ? host.replace('%', '%25') : host}]` : host;
}
