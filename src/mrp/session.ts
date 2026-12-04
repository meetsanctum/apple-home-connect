/**
 * MRP over a transport: the handshake, requests matched to replies by identifier, and every
 * message decoded once for whoever listens.
 */
import { EventEmitter } from 'node:events';
import { MRPMessage, MessageType, ConnectionState } from './messages.js';
import type { ProtocolMessage } from './types.js';
import { Closed, Refused, Unreachable } from '../errors.js';
import { loggerOf, type Logger } from '../logger.js';
import { toJson, type Recorder } from '../record.js';
import { MAX_RECORDING_ENTRY } from '../limits.js';

/**
 * What carries MRP messages: AirPlay's data channel, or a recording in tests. Emits `message`
 * with each message's bytes and `close` with the reason where it ends other than by `close()`.
 */
export interface MrpTransport {
  send(message: Buffer): Promise<void>;
  on(event: 'message', listener: (message: Buffer) => void): this;
  on(event: 'close', listener: (reason: Error) => void): this;
  close(): void;
}

/** A reply with an error code in its envelope. */
export class MrpRefused extends Refused {
  constructor(readonly errorCode: number, description: string | undefined) {
    super(`The box refused the request: error ${errorCode}${description ? ` (${description})` : ''}`);
  }
}

export interface MrpSessionOptions {
  /** The client id this side gives in DeviceInfo, the pairing's. */
  clientId: string;
  /** What this client calls itself in DeviceInfo. */
  name: string;
  logger?: Logger;
  recorder?: Recorder;
  now?: () => number;
}

interface Waiter {
  /** Undefined takes a reply of any type. */
  type?: number;
  identifier?: string;
  publishReply: boolean;
  resolve: (message: ProtocolMessage) => void;
  reject: (error: Error) => void;
}

const isError = (message: ProtocolMessage): boolean => typeof message.errorCode === 'number' && message.errorCode !== 0;

/**
 * Emits `message` with decoded updates, before the request they answer resolves, and
 * `close` once with the transport's reason.
 */
export class MrpSession extends EventEmitter {
  private waiters: Waiter[] = [];
  private closed = false;
  private started?: number;
  private recorded = false;
  private readonly log: Required<Logger>;

  constructor(private readonly transport: MrpTransport, private readonly options: MrpSessionOptions) {
    super();
    this.log = loggerOf(options.logger);
    transport.on('message', data => this.receive(data));
    transport.on('close', reason => this.end(reason));
  }

  /**
   * The handshake the TV Remote app does: DeviceInfo and its answer, then connected, the updates
   * to push, and the keyboard and volume capabilities, which the box answers in time.
   * @throws Unreachable where DeviceInfo gets no answer in 5 s, Closed
   */
  async start(): Promise<void> {
    const deviceInfo = this.wait(MessageType.DeviceInfo, undefined, 5000);
    // A box may answer before the write completes, or send DeviceInfo unasked.
    this.send(MRPMessage.deviceInfo({ uniqueIdentifier: this.options.clientId, name: this.options.name }))
      .catch(error => this.rejectAll(error));
    await deviceInfo;
    await this.send(MRPMessage.setConnectionState(ConnectionState.Connected));
    await this.send(MRPMessage.clientUpdatesConfig({ artworkUpdates: true, nowPlayingUpdates: true, volumeUpdates: true, keyboardUpdates: true }));
    await this.send(MRPMessage.bare(MessageType.GetKeyboardSession));
    // tvOS 26 doesn't always push volume capabilities unasked.
    await this.send(MRPMessage.bare(MessageType.GetVolumeControlCapabilities));
  }

  /** Send a message that gets no reply. */
  send(message: Buffer): Promise<void> {
    if (this.closed) return Promise.reject(new Closed('The player is closed'));
    if (this.options.recorder) this.record('out', MRPMessage.decode(message));
    return this.transport.send(message);
  }

  /**
   * Send a request and resolve with the reply that carries its identifier, of `type` where given.
   * @throws MrpRefused on an error reply, Unreachable without one in time, Closed
   */
  async request(
    message: Buffer,
    type: MessageType | undefined,
    { timeoutMs = 5000, publishReply = true } = {},
  ): Promise<ProtocolMessage> {
    const identifier = MRPMessage.decode(message).identifier;
    if (!identifier) throw new Error('An MRP request needs an identifier');
    const reply = this.wait(type, identifier, timeoutMs, publishReply);
    this.send(message).catch(error => this.waiters.find(each => each.identifier === identifier)?.reject(error));
    return reply;
  }

  private wait(type: number | undefined, identifier: string | undefined, timeoutMs: number, publishReply = true): Promise<ProtocolMessage> {
    return new Promise((resolve, reject) => {
      if (this.closed) { reject(new Closed('The player is closed')); return; }
      const remove = (): void => {
        clearTimeout(timer);
        this.waiters = this.waiters.filter(each => each !== waiter);
      };
      const waiter: Waiter = {
        type, identifier, publishReply,
        resolve: message => { remove(); resolve(message); },
        reject: error => { remove(); reject(error); },
      };
      const timer = setTimeout(() => waiter.reject(new Unreachable(`The box didn't answer MRP ${MessageType[type ?? -1] ?? 'request'} in time`)), timeoutMs);
      this.waiters.push(waiter);
    });
  }

  private receive(data: Buffer): void {
    if (this.closed) return;
    let message: ProtocolMessage;
    try {
      message = MRPMessage.decode(data, 'in');
    } catch (error) {
      // One message the schema can't read leaves the rest of the session readable.
      this.log.warn('Unreadable MRP message', { error: String(error) });
      return;
    }
    const heardAt = this.options.now?.() ?? Date.now();
    this.record('in', message, heardAt);
    // A box answers an error without a type, so an error with the identifier ends a typed wait.
    const waiter = this.waiters.find(each =>
      (each.identifier === undefined || each.identifier === message.identifier) &&
      (each.type === undefined || each.type === message.type || (each.identifier !== undefined && isError(message))));
    if (waiter?.publishReply !== false) this.notify(() => this.emit('message', message, heardAt));
    if (!waiter) return;
    if (isError(message)) waiter.reject(new MrpRefused(message.errorCode!, message.errorDescription));
    else waiter.resolve(message);
  }

  /** Run a listener without letting an exception interrupt the session. */
  notify(listener: () => void): void {
    try {
      listener();
    } catch (error) {
      this.log.warn('An MRP listener threw', { error: String(error) });
    }
  }

  private record(direction: 'in' | 'out', message: ProtocolMessage, now?: number): void {
    if (!this.options.recorder) return;
    now ??= this.options.now?.() ?? Date.now();
    this.started ??= now;
    try {
      const messageJson = toJson(message, MAX_RECORDING_ENTRY);
      const origin = this.recorded ? {} : { startedAt: this.started };
      this.options.recorder({ channel: 'mrp', direction, at: now - this.started, ...origin, message: messageJson });
      this.recorded = true;
    } catch {
      // An oversized entry or a failing recorder leaves the session open.
    }
  }

  private rejectAll(error: Error): void {
    for (const waiter of [...this.waiters]) waiter.reject(error);
  }

  private end(reason: Error | undefined): void {
    if (this.closed) return;
    this.closed = true;
    this.rejectAll(reason ?? new Closed('The player is closed'));
    this.emit('close', reason);
  }

  /** Close the session and its transport; emits `close` without a reason. */
  close(): void {
    if (this.closed) return;
    this.transport.close();
    this.end(undefined);
  }
}
