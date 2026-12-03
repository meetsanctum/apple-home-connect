/**
 * A Companion connection: TCP to the box's companion-link port, pair-verify with stored keys,
 * then OPACK messages in encrypted frames. Requests carry an `_x` the reply echoes; anything
 * else the box sends is an event.
 */
import { EventEmitter } from 'node:events';
import type { Socket } from 'node:net';
import { connectSocket } from '../net.js';
import { hkdfSha512 } from '../util/crypto.js';
import { VerifyExchange } from '../auth/verify.js';
import { FrameType, encodeFrame, readFrame, type Frame } from './framing.js';
import { CompanionSession } from './companion-session.js';
import { opackEncode, opackDecode, type OpackValue, type OpackDict } from './opack.js';
import { MAX_COMPANION_FRAME, MAX_PAIRING_MESSAGE, MAX_RECORDING_ENTRY } from '../limits.js';
import { AppleHomeError, Closed, ProtocolError, Refused, Unreachable, fromSocketError } from '../errors.js';
import { loggerOf, type Logger } from '../logger.js';
import { toJson, type Recorder } from '../record.js';
import type { HAPCredentials } from '../auth/types.js';

/** Largest request ID a box echoes unchanged (one-byte OPACK integers are signed). */
const MAX_TRANSFER_ID = 127;
/** How long a timed-out request ID stays reserved in case its reply arrives late. */
const LATE_REPLY_WINDOW_MS = 30_000;
/** How long the box has for each pair-verify message. */
const VERIFY_TIMEOUT_MS = 5000;
/**
 * A box that drops a session while asleep says nothing; with TCP keepalive after this much
 * quiet, the first probe after the drop gets a reset.
 */
const KEEPALIVE_IDLE_MS = 10_000;

/** An unsolicited message from the box. */
export interface CompanionEvent {
  /** Its name (`_i`), such as `SystemStatus` or `_iMC`. */
  identifier: string | undefined;
  /** The whole message; its content is under `_c`. */
  data: OpackDict;
}

/** What a Companion link needs of its connection; tests replay recordings through it. */
export interface CompanionChannel {
  /** Send a request and resolve with the whole reply. @throws Refused on an `_em` reply */
  sendRequest(identifier: string, content: OpackDict, timeoutMs?: number): Promise<OpackDict>;
  /** Send a message that gets no reply. */
  sendMessage(identifier: string, content: OpackDict): void;
  on(event: 'event', listener: (event: CompanionEvent) => void): this;
  /** The connection ended; `error` says why where it wasn't closed on this side. */
  on(event: 'close', listener: (error?: Error) => void): this;
  close(): void;
}

/** Content as the envelope `{ _t, _c }`. */
const envelope = (content: OpackDict, type: number): OpackDict => new Map<OpackValue, OpackValue>([['_t', type], ['_c', content]]);

export interface CompanionConnectionOptions {
  logger?: Logger;
  recorder?: Recorder;
}

/** An authenticated, encrypted Companion connection to one box. */
export class CompanionConnection extends EventEmitter implements CompanionChannel {
  private socket?: Socket;
  private closed = false;
  private connecting = false;
  private setupAbort?: AbortController;
  private session?: CompanionSession;
  private buffer: Buffer = Buffer.alloc(0);
  // A box may treat transaction zero as unacknowledged traffic.
  private transferId = 1;
  private timedOutIds = new Map<number, NodeJS.Timeout>();
  private pendingRequests = new Map<number, { resolve: (value: OpackDict) => void; reject: (error: Error) => void }>();
  private frameWaiter?: { last: boolean; resolve: (frame: Frame) => void; reject: (error: Error) => void };
  private readonly log: Required<Logger>;
  private readonly recorder?: Recorder;
  private started?: number;

  constructor(
    private readonly host: string,
    private readonly port: number,
    private readonly credentials: HAPCredentials,
    options: CompanionConnectionOptions = {},
  ) {
    super();
    this.log = loggerOf(options.logger);
    this.recorder = options.recorder;
  }

  /**
   * Open the connection and run pair-verify; resolves once messages are encrypted.
   * @throws PairingLost where the box doesn't know these keys, Refused, Unreachable, ProtocolError or Closed
   */
  async connect(): Promise<void> {
    if (this.connecting || this.socket) throw new Error('Companion already connected');
    this.connecting = true;
    this.closed = false;
    this.setupAbort = new AbortController();
    try {
      const socket = await connectSocket(this.host, this.port, undefined, this.setupAbort.signal);
      if (this.closed) { socket.destroy(); throw new Closed('Closed while connecting'); }
      this.socket = socket;
      socket.setKeepAlive(true, KEEPALIVE_IDLE_MS);
      socket.on('error', err => { if (this.socket === socket) this.fail(fromSocketError(err)); });
      socket.on('close', () => { if (this.socket === socket) this.fail(new Unreachable('The box closed the Companion connection')); });
      socket.on('data', (data: Buffer) => this.onData(data));
      await this.pairVerify();
      if (this.closed) throw new Closed('Closed while connecting');
      this.log.debug('Companion connected', { host: this.host, port: this.port });
    } catch (error) {
      this.close();
      throw error;
    } finally {
      this.connecting = false;
    }
  }

  private async pairVerify(): Promise<void> {
    const exchange = new VerifyExchange(this.credentials);
    const m2 = this.pairingReply();
    this.writePairing(FrameType.PV_Start, exchange.m1(), new Map([['_auTy', 4]]));
    const m3 = await exchange.m3(await m2);
    if (this.closed) throw new Closed('Closed while connecting');
    const m4 = this.pairingReply(true);
    this.writePairing(FrameType.PV_Next, m3);
    const secret = exchange.m4(await m4);
    const outputKey = await hkdfSha512(secret, '', 'ClientEncrypt-main', 32);
    const inputKey = await hkdfSha512(secret, '', 'ServerEncrypt-main', 32);
    if (this.closed) throw new Closed('Closed while connecting');
    this.session = new CompanionSession(outputKey, inputKey);
    // Frames that came with M4 are encrypted ones.
    if (this.buffer.length > 0) this.processEncryptedFrames();
    this.socket?.resume();
  }

  /** Send HAP data as `{ _pd, ...extra }`, unencrypted. */
  private writePairing(type: FrameType, tlv: Buffer, extra?: Map<OpackValue, OpackValue>): void {
    const payload = new Map<OpackValue, OpackValue>([['_pd', tlv], ...(extra ?? [])]);
    this.writeRaw(encodeFrame(type, opackEncode(payload)));
  }

  /** The `_pd` of the next PV_Next frame; register before writing, so a fast reply isn't missed. */
  private async pairingReply(last = false): Promise<Buffer> {
    const frame = await new Promise<Frame>((resolve, reject) => {
      if (this.closed) { reject(new Closed('Closed while connecting')); return; }
      const timer = setTimeout(() => {
        this.frameWaiter = undefined;
        reject(new Unreachable("The box didn't answer pair-verify in time"));
      }, VERIFY_TIMEOUT_MS);
      this.frameWaiter = {
        last,
        resolve: frame => { clearTimeout(timer); resolve(frame); },
        reject: error => { clearTimeout(timer); reject(error); },
      };
    });
    let decoded: OpackValue;
    try {
      decoded = opackDecode(frame.payload);
    } catch (cause) {
      throw new ProtocolError("A pair-verify frame isn't OPACK", { cause });
    }
    const data = decoded instanceof Map ? decoded.get('_pd') : undefined;
    if (!Buffer.isBuffer(data)) throw new ProtocolError('A pair-verify frame has no pairing data');
    return data;
  }

  /**
   * Send a request, `{ _i, _t: 2, _c, _x }`, and resolve with the whole reply.
   * @throws Refused on an `_em` reply, Unreachable on a timeout or a dropped connection, Closed
   */
  sendRequest(identifier: string, content: OpackDict, timeoutMs = 5000): Promise<OpackDict> {
    if (!this.session || !this.socket) return Promise.reject(new Closed('Companion not connected'));
    const tid = this.nextTransferId();
    if (tid === undefined) return Promise.reject(new Unreachable('Companion has no free request ID: the box answers nothing'));
    const message = envelope(content, 2);
    message.set('_i', identifier);
    message.set('_x', tid);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(tid);
        // Keep the ID out of rotation so a late reply can't resolve a newer request.
        const release = setTimeout(() => this.timedOutIds.delete(tid), LATE_REPLY_WINDOW_MS);
        release.unref();
        this.timedOutIds.set(tid, release);
        reject(new Unreachable(`The box didn't answer ${identifier} in time`));
      }, timeoutMs);
      this.pendingRequests.set(tid, {
        resolve: reply => {
          clearTimeout(timer);
          if (reply.has('_em')) reject(new Refused(`The box refused ${identifier}: ${String(reply.get('_em'))}`));
          else resolve(reply);
        },
        reject: error => { clearTimeout(timer); reject(error); },
      });
      this.writeMessage(message);
    });
  }

  /** Send an event, `{ _i, _t: 1, _c, _x }`, which gets no reply. */
  sendMessage(identifier: string, content: OpackDict): void {
    if (!this.session || !this.socket) throw new Closed('Companion not connected');
    const message = envelope(content, 1);
    message.set('_i', identifier);
    message.set('_x', this.nextTransferId() ?? this.transferId);
    this.writeMessage(message);
  }

  /**
   * Boxes read one-byte OPACK integers as signed, so an ID from 128 to 255 comes back changed
   * and its reply never matches. Keep IDs in 1..127, skipping any still in use.
   */
  private nextTransferId(): number | undefined {
    for (let attempt = 0; attempt < MAX_TRANSFER_ID; attempt++) {
      const id = this.transferId;
      this.transferId = id >= MAX_TRANSFER_ID ? 1 : id + 1;
      if (!this.pendingRequests.has(id) && !this.timedOutIds.has(id)) return id;
    }
    return undefined;
  }

  private writeMessage(message: OpackDict): void {
    this.record('out', message);
    try {
      this.writeRaw(this.session!.encrypt(FrameType.E_OPACK, opackEncode(message)));
    } catch (error) {
      this.fail(fromSocketError(error));
    }
  }

  /** End the connection on this side. Idempotent; emits `close` without an error once it had a socket. */
  close(): void {
    this.shutDown(new Closed('Companion closed'), undefined);
  }

  /** End the connection for a reason from the box or the network; `close` carries it. */
  private fail(error: unknown): void {
    const reason = error instanceof Error ? error : new Error(String(error));
    this.shutDown(reason, reason);
  }

  private shutDown(reason: Error, reported: Error | undefined): void {
    if (this.closed) return;
    this.closed = true;
    this.setupAbort?.abort();
    const hadSocket = !!this.socket;
    this.frameWaiter?.reject(reason);
    this.frameWaiter = undefined;
    for (const pending of this.pendingRequests.values()) pending.reject(reason);
    this.pendingRequests.clear();
    for (const timer of this.timedOutIds.values()) clearTimeout(timer);
    this.timedOutIds.clear();
    this.socket?.destroy();
    this.socket = undefined;
    this.session = undefined;
    this.buffer = Buffer.alloc(0);
    if (reported) this.log.debug('Companion connection ended', { reason: reported.message });
    if (hadSocket) this.emit('close', reported);
  }

  private writeRaw(data: Buffer): void {
    const socket = this.socket;
    if (!socket) throw new Closed('Companion not connected');
    socket.write(data, err => { if (err && this.socket === socket) this.fail(fromSocketError(err)); });
  }

  private onData(data: Buffer): void {
    if (this.closed) return;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, data]) : data;
    try {
      if (this.session) this.processEncryptedFrames();
      else this.processRawFrames();
    } catch (error) {
      this.fail(error instanceof AppleHomeError ? error : new ProtocolError('Unreadable Companion data', { cause: error }));
    }
  }

  /** Before encryption: hand PV_Next frames to pair-verify; drop the rest. */
  private processRawFrames(): void {
    while (this.buffer.length) {
      const frame = readFrame(this.buffer, MAX_PAIRING_MESSAGE);
      if (!frame) return;
      this.buffer = this.buffer.subarray(4 + frame.payload.length);
      const waiter = this.frameWaiter;
      if (waiter && frame.type === FrameType.PV_Next) {
        this.frameWaiter = undefined;
        if (waiter.last) this.socket?.pause();
        waiter.resolve(frame);
        if (waiter.last) return;
      }
    }
  }

  /** Decrypt and dispatch every complete frame; a frame that fails ends the connection. */
  private processEncryptedFrames(): void {
    // A frame is a 4-byte header and ciphertext with its 16-byte tag, which the length counts.
    while (this.buffer.length >= 4 && this.session) {
      const frame = readFrame(this.buffer, MAX_COMPANION_FRAME);
      if (!frame) break;
      const { payload } = frame;
      const header = this.buffer.subarray(0, 4);
      this.buffer = this.buffer.subarray(4 + payload.length);
      // Companion leaves empty frames unencrypted; decrypting one would consume a nonce.
      if (payload.length === 0) continue;
      if (payload.length < 16) throw new ProtocolError('A Companion frame is shorter than its tag');
      let message: OpackValue;
      try {
        message = opackDecode(this.session.decrypt(header, payload));
      } catch (cause) {
        throw new ProtocolError("A Companion frame didn't decrypt or decode", { cause });
      }
      this.handleMessage(message);
    }
  }

  /** A `_t: 3` reply resolves its request or frees a timed-out ID; any other dictionary is an event. */
  private handleMessage(value: OpackValue): void {
    if (!(value instanceof Map)) return;
    this.record('in', value);
    const transferId = value.get('_x');
    if (value.get('_t') === 3 && typeof transferId === 'number') {
      const pending = this.pendingRequests.get(transferId);
      if (pending) {
        this.pendingRequests.delete(transferId);
        pending.resolve(value);
        return;
      }
      const late = this.timedOutIds.get(transferId);
      if (late) {
        clearTimeout(late);
        this.timedOutIds.delete(transferId);
        return;
      }
    }
    const identifier = value.get('_i');
    // A listener that throws, such as a caller's change handler, is the caller's error, not the box's.
    try {
      this.emit('event', { identifier: typeof identifier === 'string' ? identifier : undefined, data: value } satisfies CompanionEvent);
    } catch (error) {
      this.log.warn('A Companion listener threw', { error: String(error) });
    }
  }

  private record(direction: 'in' | 'out', message: OpackDict): void {
    if (!this.recorder) return;
    const now = Date.now();
    this.started ??= now;
    try {
      this.recorder({ channel: 'companion', direction, at: now - this.started, message: toJson(message, MAX_RECORDING_ENTRY) });
    } catch {
      // An oversized entry or a failing recorder leaves the connection open.
    }
  }
}
