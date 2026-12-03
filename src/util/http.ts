/**
 * A keep-alive HTTP client for AirPlay's pairing endpoints (`/pair-pin-start`, `/pair-setup`),
 * which a box answers only on one TCP connection.
 */

import http from 'node:http';
import { MAX_PAIRING_MESSAGE } from '../limits.js';
import { ProtocolError, Unreachable, fromSocketError } from '../errors.js';
import { CONNECT_TIMEOUT_MS } from '../net.js';


/** Headers an AirPlay sender sends on pairing requests; X-Apple-HKP: 3 selects HomeKit-style pairing. */
const DEFAULT_HEADERS: Record<string, string> = {
  'User-Agent': 'AirPlay/320.20',
  Connection: 'keep-alive',
  'X-Apple-HKP': '3',
  'Content-Type': 'application/octet-stream',
};

/** An HTTP status of 400 or more, from a box that answered. */
export class HttpStatusError extends Error {
  override name = 'HttpStatusError';
  constructor(readonly status: number, readonly path: string) {
    super(`HTTP ${status} from ${path}`);
  }
}

/** Persistent HTTP client that reuses a single TCP connection. */
export class PersistentHttp {
  private agent: http.Agent;

  /**
   * @param timeoutMs How long a request may take in all, from sending to the answer's end; 0 sets no limit.
   * @param maxBody The largest response body taken; the default fits any pairing message.
   */
  constructor(
    private readonly host: string,
    private readonly port: number,
    private readonly headers: Record<string, string> = DEFAULT_HEADERS,
    private readonly timeoutMs = 10_000,
    private readonly maxBody = MAX_PAIRING_MESSAGE,
  ) {
    this.agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  }

  /**
   * POST a raw body and resolve with the full response body.
   * @throws HttpStatusError on a status of 400 or more, Unreachable when the box can't be reached
   *   or stops answering, ProtocolError on a response over the size limit
   */
  async post(path: string, body: Buffer): Promise<Buffer> {
    const response = await this.request('POST', path, body);
    if (response.status >= 400) throw new HttpStatusError(response.status, path);
    return response.body;
  }

  /** Raw GET/POST response; see `post` for its errors other than the status. */
  async request(method: 'GET' | 'POST', path: string, body: Buffer = Buffer.alloc(0)): Promise<{ status: number; body: Buffer }> {
    try {
      return await this.send(method, path, body);
    } catch (error) {
      throw fromSocketError(error);
    }
  }

  private send(method: 'GET' | 'POST', path: string, body: Buffer): Promise<{ status: number; body: Buffer }> {
    return new Promise((outerResolve, outerReject) => {
      // A deadline, not an idle timer: a box that keeps sending interim answers or trickles bytes
      // never goes idle.
      const deadline = this.timeoutMs > 0
        ? setTimeout(() => req.destroy(new Unreachable(`The box didn't answer ${path} in time`)), this.timeoutMs)
        : undefined;
      const resolve = (value: { status: number; body: Buffer }): void => { clearTimeout(deadline); outerResolve(value); };
      const reject = (error: unknown): void => { clearTimeout(deadline); outerReject(error); };
      const req = http.request(
        {
          hostname: this.host,
          port: this.port,
          path,
          method,
          agent: this.agent,
          headers: { ...this.headers, 'Content-Length': String(body.length) },
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('error', reject);
          res.on('aborted', () => reject(new Unreachable('The box ended its answer early')));
          res.on('data', (c: Buffer) => {
            size += c.length;
            if (size <= this.maxBody) { chunks.push(c); return; }
            reject(new ProtocolError(`The answer to ${path} is over ${this.maxBody} bytes`));
            res.destroy();
          });
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
        },
      );
      // req.setTimeout only arms after connect, so bound a fresh handshake separately; otherwise a stale
      // address waits out the OS SYN timeout (~75 s macOS).
      req.on('socket', (socket) => {
        if (!socket.connecting) return; // reused keep-alive socket
        const timer = setTimeout(() => req.destroy(new Unreachable(`Connect to ${this.host}:${this.port} timed out`)), CONNECT_TIMEOUT_MS);
        const clear = (): void => clearTimeout(timer);
        socket.once('connect', clear);
        req.once('close', clear);
      });
      req.on('error', reject);
      req.write(body);
      req.end();
    });
  }

  /** Close the pooled socket. */
  destroy(): void {
    this.agent.destroy();
  }
}
