/**
 * AirPlay pair-setup: POST /pair-pin-start makes the box show a code, then the HAP messages go
 * as POSTs to /pair-setup on the same keep-alive connection.
 */
import { SetupExchange, readSetupChallenge } from '../auth/setup.js';
import { PersistentHttp, HttpStatusError } from '../util/http.js';
import { Closed, NotAllowed, Refused } from '../errors.js';
import { loggerOf, type Logger } from '../logger.js';
import type { HAPCredentials } from '../auth/types.js';

/** Statuses with which a box's AirPlay access setting refuses this client. */
const NOT_ALLOWED = new Set([401, 403, 470]);

function statusError(error: unknown): unknown {
  if (!(error instanceof HttpStatusError)) return error;
  if (NOT_ALLOWED.has(error.status)) return new NotAllowed(`The box doesn't allow pairing from here (HTTP ${error.status})`, { cause: error });
  return new Refused(`The box refused pairing (HTTP ${error.status} from ${error.path})`, { cause: error });
}

export class AirPlayPairSetup {
  private readonly http: PersistentHttp;
  private readonly exchange = new SetupExchange();
  private readonly log: Required<Logger>;
  private closed = false;

  constructor(host: string, port: number, options: { logger?: Logger } = {}) {
    this.http = new PersistentHttp(host, port);
    this.log = loggerOf(options.logger);
  }

  /** Make the box show its code. @throws NotAllowed, Refused, Unreachable */
  async start(): Promise<void> {
    this.log.debug('AirPlay pair-pin-start');
    try {
      await this.http.post('/pair-pin-start', Buffer.alloc(0));
    } catch (error) {
      throw statusError(error);
    }
  }

  /**
   * Complete pairing with the code; closes the connection either way.
   * @throws WrongCode, NotAllowed, Refused, Unreachable, ProtocolError or Closed
   */
  async finish(code: string): Promise<HAPCredentials> {
    if (this.closed) throw new Closed('Pairing closed');
    try {
      const m2 = await this.http.post('/pair-setup', this.exchange.m1());
      this.exchange.m4(await this.http.post('/pair-setup', this.exchange.m3(code, readSetupChallenge(m2))));
      const m5 = await this.exchange.m5();
      if (this.closed) throw new Closed('Pairing closed');
      return await this.exchange.m6(await this.http.post('/pair-setup', m5));
    } catch (error) {
      throw statusError(error);
    } finally {
      this.destroy();
    }
  }

  destroy(): void {
    this.closed = true;
    this.http.destroy();
  }
}
