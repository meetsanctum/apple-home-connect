/**
 * Companion pair-setup: the code on the box's screen, over Companion frames. The HAP messages
 * travel in OPACK dictionaries under `_pd`, M1 in a PS_Start frame and the rest in PS_Next.
 */
import type { Socket } from 'node:net';
import { connectSocket } from '../net.js';
import { SetupExchange, readSetupChallenge } from '../auth/setup.js';
import { FrameType, encodeFrame, parseFrames, type Frame } from './framing.js';
import { opackEncode, opackDecode, type OpackValue } from './opack.js';
import { MAX_PAIRING_MESSAGE, MAX_PAIRING_QUEUE_BYTES, MAX_PAIRING_QUEUE_FRAMES } from '../limits.js';
import { AppleHomeError, Closed, CodeExpired, ProtocolError, Unreachable } from '../errors.js';
import { loggerOf, type Logger } from '../logger.js';
import type { HAPCredentials } from '../auth/types.js';

/** How long the box has to answer each pairing message. */
const REPLY_TIMEOUT_MS = 10_000;

/**
 * One pair-setup over its own TCP connection: `start()` makes the box show a code, and
 * `finish(code)` completes it. The connection stays open between the two while someone reads the
 * code, so what the box may send meanwhile is held to a few frames.
 */
export class CompanionPairSetup {
  private socket?: Socket;
  /** Why the connection ended before `finish`, if it did; tvOS ends it ~35 s after showing the code. */
  private ended?: Error;
  private buffer: Buffer = Buffer.alloc(0);
  private readonly exchange: SetupExchange;
  private sentFirst = false;
  /** `_x` value for the next outgoing pairing message. */
  private xid = 0;
  private m2?: ReturnType<typeof readSetupChallenge>;
  private queue: Frame[] = [];
  private queuedBytes = 0;
  private waiter?: { resolve: (frame: Frame) => void; reject: (error: Error) => void };
  private readonly log: Required<Logger>;

  constructor(
    private readonly host: string,
    private readonly port: number,
    options: {
      /** What the box lists this pairing as, under Remote App and Devices. */
      name?: string;
      logger?: Logger;
    } = {},
  ) {
    this.exchange = new SetupExchange(options.name);
    this.log = loggerOf(options.logger);
  }

  /** Open the connection and send M1; the box shows its code once M2 arrives. */
  async start(): Promise<void> {
    const socket = await connectSocket(this.host, this.port);
    this.socket = socket;
    socket.on('error', error => this.end(new Unreachable('The pairing connection failed', { cause: error })));
    socket.on('close', () => this.end(new CodeExpired('The box ended pairing: its code expired')));
    socket.on('data', (data: Buffer) => this.onData(data));
    this.log.debug('Companion pair-setup M1');
    this.send(this.exchange.m1());
    try {
      this.m2 = readSetupChallenge(await this.receive());
    } catch (error) {
      if (error instanceof CodeExpired) throw new Unreachable('The box closed the connection before showing a code', { cause: error });
      throw error;
    }
  }

  /**
   * Complete pairing with the code; closes the connection either way.
   * @throws WrongCode, CodeExpired, Unreachable, Refused or ProtocolError
   */
  async finish(code: string): Promise<HAPCredentials> {
    try {
      if (!this.m2) throw new Error('start() must finish before finish()');
      if (this.ended) throw this.ended;
      this.send(this.exchange.m3(code, this.m2));
      this.exchange.m4(await this.receive());
      this.send(await this.exchange.m5());
      return await this.exchange.m6(await this.receive());
    } finally {
      this.destroy();
    }
  }

  /** Close the connection. Safe to call more than once. */
  destroy(): void {
    this.end(new Closed('Pairing closed'));
    this.socket?.destroy();
    this.socket = undefined;
  }

  private end(reason: Error): void {
    if (this.ended) return;
    this.ended = reason;
    this.queue = [];
    this.queuedBytes = 0;
    this.waiter?.reject(reason);
    this.waiter = undefined;
  }

  /** Send HAP data in `{ _pd, _pwTy: 1, _x }`: PIN pairing, with a counting `_x`. */
  private send(tlv: Buffer): void {
    const type = this.sentFirst ? FrameType.PS_Next : FrameType.PS_Start;
    this.sentFirst = true;
    const payload = new Map<OpackValue, OpackValue>([['_pd', tlv], ['_pwTy', 1], ['_x', this.xid++]]);
    this.socket?.write(encodeFrame(type, opackEncode(payload)));
  }

  /** The next frame's `_pd` HAP data. */
  private async receive(): Promise<Buffer> {
    const frame = await this.nextFrame();
    let decoded: OpackValue;
    try {
      decoded = opackDecode(frame.payload);
    } catch (cause) {
      throw new ProtocolError("A Companion pairing frame isn't OPACK", { cause });
    }
    const data = decoded instanceof Map ? decoded.get('_pd') : undefined;
    if (!Buffer.isBuffer(data)) throw new ProtocolError('A Companion pairing frame has no pairing data');
    return data;
  }

  private nextFrame(): Promise<Frame> {
    const queued = this.queue.shift();
    if (queued) {
      this.queuedBytes -= queued.payload.length;
      return Promise.resolve(queued);
    }
    if (this.ended) return Promise.reject(this.ended);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = undefined;
        reject(new Unreachable("The box didn't answer the pairing in time"));
      }, REPLY_TIMEOUT_MS);
      this.waiter = {
        resolve: frame => { clearTimeout(timer); resolve(frame); },
        reject: error => { clearTimeout(timer); reject(error); },
      };
    });
  }

  private onData(data: Buffer): void {
    if (this.ended) return;
    try {
      this.buffer = Buffer.concat([this.buffer, data]);
      const { frames, remainder } = parseFrames(this.buffer, MAX_PAIRING_MESSAGE);
      this.buffer = remainder;
      for (const frame of frames) {
        // tvOS 27 answers PS_Start with an empty 0x01 frame before M2; it carries no pairing data.
        if (frame.payload.length === 0) continue;
        const waiter = this.waiter;
        if (waiter) {
          this.waiter = undefined;
          waiter.resolve(frame);
          continue;
        }
        this.queue.push(frame);
        this.queuedBytes += frame.payload.length;
        if (this.queue.length > MAX_PAIRING_QUEUE_FRAMES || this.queuedBytes > MAX_PAIRING_QUEUE_BYTES) {
          throw new ProtocolError('The box sent more pairing frames than were asked for');
        }
      }
    } catch (error) {
      this.end(error instanceof AppleHomeError ? error : new ProtocolError('Unreadable pairing data', { cause: error }));
      this.socket?.destroy();
    }
  }
}
