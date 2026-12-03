/**
 * An AirPlay 2 remote-control session: pair-verify on the control socket with a pairing's keys,
 * or a transient pair-setup where the box keeps no pairing, as a HomePod; then encrypted RTSP to
 * set up the event channel, RECORD, a feedback request every 2 s, and the data channel that
 * carries MRP. Loss of any of the three sockets ends the whole session.
 */
import { EventEmitter } from 'node:events';
import type { Socket } from 'node:net';
import { randomBytes, randomUUID } from 'node:crypto';
import bplistCreator from 'bplist-creator';
import { connectSocket, hostForURL } from '../net.js';
import { HAPSession } from '../util/hap-session.js';
import { hkdfSha512 } from '../util/crypto.js';
import { VerifyExchange } from '../auth/verify.js';
import { TransientExchange } from '../auth/transient.js';
import { parseHTTPMessage, statusOf, type ParsedHTTP } from './http-message.js';
import { EventChannel, EVENT_KEYS } from './event-channel.js';
import { DataChannel, dataKeys } from './data-channel.js';
import { MAX_PAIRING_MESSAGE, MAX_RTSP_BODY, isBoxPort } from '../limits.js';
import { AppleHomeError, Closed, NotAllowed, ProtocolError, Refused, Unreachable, fromSocketError } from '../errors.js';
import { loggerOf, type Logger } from '../logger.js';
import type { HAPCredentials } from '../auth/types.js';
import type { MrpTransport } from '../mrp/session.js';
import { parsePlist, type Value as PlistValue } from '../util/plist.js';

/** What reading a SETUP reply's property list may cost: twice the largest body. */
const PLIST_WORK = 2 * MAX_RTSP_BODY;

/** `clientTypeUUID` that asks for an MRP data stream (stream type 130). */
const DATA_CHANNEL_TYPE_UUID = '1910A70F-DBC0-4242-AF95-115DB30604E1';
/** How long the box has to answer a request on the control socket. */
const REPLY_TIMEOUT_MS = 5000;
const FEEDBACK_EVERY_MS = 2000;
/** Statuses with which a HomePod's speaker access setting refuses a transient pairing. */
const NOT_ALLOWED = new Set([401, 403, 470]);

/**
 * How a session proves itself: with a pairing's keys, or by a transient pair-setup, which a box
 * that keeps no pairing takes on every connection.
 */
export type Access = HAPCredentials | 'transient';

export interface AirPlaySessionOptions {
  /** What this client calls itself in SETUP. */
  name: string;
  logger?: Logger;
}

/**
 * Carries MRP messages to and from one box. Emits `message` with each MRP message's bytes and,
 * once, `close` with the reason where the session ends other than by `close()`.
 */
export class AirPlaySession extends EventEmitter implements MrpTransport {
  private socket?: Socket;
  private control?: HAPSession;
  private secret?: Buffer;
  private received: Buffer = Buffer.alloc(0);
  private plaintext: Buffer = Buffer.alloc(0);
  private waiter?: { cseq?: string; resolve: (message: ParsedHTTP) => void; reject: (error: Error) => void };
  private queue: Promise<unknown> = Promise.resolve();
  private cseq = 0;
  private readonly sessionId = String(Math.floor(Math.random() * 0xffffffff));
  private readonly dacpId = randomBytes(8).toString('hex');
  private readonly activeRemote = String(Math.floor(Math.random() * 0xffffffff));
  private localAddress = '';
  private peerAddress = '';
  private events?: EventChannel;
  private data?: DataChannel;
  private feedback?: NodeJS.Timeout;
  private closed = false;
  private readonly setupAbort = new AbortController();
  private readonly log: Required<Logger>;

  constructor(
    private readonly host: string,
    private readonly port: number,
    private readonly access: Access,
    private readonly options: AirPlaySessionOptions,
  ) {
    super();
    this.log = loggerOf(options.logger);
  }

  /**
   * Set the session up as far as an open data channel; MRP's handshake comes after.
   * @throws PairingLost with keys the box doesn't know, NotAllowed where it refuses a transient
   *   pairing, Refused, Unreachable, ProtocolError or Closed
   */
  async open(): Promise<void> {
    try {
      const socket = await connectSocket(this.host, this.port, undefined, this.setupAbort.signal);
      if (this.closed) { socket.destroy(); throw new Closed('Closed while connecting'); }
      this.socket = socket;
      this.localAddress = socket.localAddress ?? '';
      this.peerAddress = this.controlPeer(socket);
      socket.on('data', (data: Buffer) => this.onData(data));
      socket.on('error', error => this.fail(fromSocketError(error)));
      socket.on('close', () => this.fail(new Unreachable('The box closed the AirPlay connection')));

      const secret = this.access === 'transient' ? await this.pairTransient() : await this.pairVerify(this.access);
      await this.encryptControl(secret);
      this.log.debug(this.access === 'transient' ? 'AirPlay transient pairing done' : 'AirPlay pair-verify done');
      await this.openEventChannel();
      await this.request('RECORD', this.rtspUri);
      this.feedback = setInterval(() => this.sendFeedback(), FEEDBACK_EVERY_MS);
      await this.openDataChannel();
      if (this.closed) throw new Closed('Closed while connecting');
      this.log.debug('AirPlay session open', { host: this.host, port: this.port });
    } catch (error) {
      this.close();
      throw error;
    }
  }

  private controlPeer(socket: Socket): string {
    const address = socket.remoteAddress;
    if (!address) throw new Unreachable('The AirPlay control socket has no peer address');
    if (!/^fe[89ab][0-9a-f]:/i.test(address) || address.includes('%')) return address;
    // Link-local reconnects need the interface of the established socket.
    const scope = socket.localAddress?.split('%')[1] ?? this.host.split('%')[1];
    if (!scope) throw new Unreachable('The AirPlay control socket has no IPv6 interface scope');
    return `${address}%${scope}`;
  }

  /** Send one MRP message. */
  send(message: Buffer): Promise<void> {
    if (!this.data || this.closed) return Promise.reject(new Closed('The AirPlay session is closed'));
    return this.data.send(message);
  }

  /** Pair-verify with a pairing's keys, as plain HTTP POSTs on the control socket. */
  private async pairVerify(credentials: HAPCredentials): Promise<Buffer> {
    const exchange = new VerifyExchange(credentials);
    const m2 = await this.post('/pair-verify', exchange.m1());
    const m4 = await this.post('/pair-verify', await exchange.m3(m2));
    return exchange.m4(m4);
  }

  /** A transient pair-setup, as plain HTTP POSTs on the control socket. */
  private async pairTransient(): Promise<Buffer> {
    const exchange = new TransientExchange();
    const m2 = await this.post('/pair-setup', exchange.m1());
    return exchange.m4(await this.post('/pair-setup', exchange.m3(m2)));
  }

  /** Everything on the control socket after pairing is encrypted with keys from its secret. */
  private async encryptControl(secret: Buffer): Promise<void> {
    const output = await hkdfSha512(secret, 'Control-Salt', 'Control-Write-Encryption-Key', 32);
    const input = await hkdfSha512(secret, 'Control-Salt', 'Control-Read-Encryption-Key', 32);
    if (this.closed) throw new Closed('Closed while connecting');
    this.secret = secret;
    this.control = new HAPSession(output, input);
  }

  private post(path: string, body: Buffer): Promise<Buffer> {
    const head = [
      `POST ${path} HTTP/1.1`,
      `Host: ${hostForURL(this.host, false)}:${this.port}`,
      'User-Agent: AirPlay/320.20',
      'Connection: keep-alive',
      // 4 asks for a transient pairing, 3 for pair-verify with keys.
      `X-Apple-HKP: ${this.access === 'transient' ? 4 : 3}`,
      'Content-Type: application/octet-stream',
      `Content-Length: ${body.length}`,
      '',
      '',
    ].join('\r\n');
    const transient = this.access === 'transient';
    const refusal = (status: number): AppleHomeError => transient && NOT_ALLOWED.has(status)
      ? new NotAllowed(`The box doesn't let this client connect (HTTP ${status} from ${path})`)
      : new Refused(`The box refused POST ${path} (status ${status})`);
    return this.exchange(Buffer.concat([Buffer.from(head), body]), `POST ${path}`, undefined, refusal).then(reply => reply.body);
  }

  /** RTSP request, encrypted, with the headers every request carries. */
  private request(method: string, uri: string, headers: Record<string, string> = {}, body?: Buffer): Promise<ParsedHTTP> {
    const cseq = String(++this.cseq);
    const all: Record<string, string> = {
      CSeq: cseq,
      'User-Agent': 'AirPlay/620.14.6',
      'DACP-ID': this.dacpId,
      'Active-Remote': this.activeRemote,
      'Client-Instance': this.dacpId,
      ...headers,
    };
    if (body) all['Content-Length'] = String(body.length);
    let head = `${method} ${uri} RTSP/1.0\r\n`;
    for (const [name, value] of Object.entries(all)) head += `${name}: ${value}\r\n`;
    head += '\r\n';
    const plain = body ? Buffer.concat([Buffer.from(head), body]) : Buffer.from(head);
    return this.exchange(plain, `RTSP ${method}`, cseq);
  }

  /**
   * One request and its response. Requests take turns, and RTSP replies must echo the CSeq.
   */
  private exchange(
    plain: Buffer,
    what: string,
    cseq?: string,
    refusal = (status: number): AppleHomeError => new Refused(`The box refused ${what} (status ${status})`),
  ): Promise<ParsedHTTP> {
    const turn = this.queue.then(() => new Promise<ParsedHTTP>((resolve, reject) => {
      const socket = this.socket;
      if (!socket || this.closed) { reject(new Closed('The AirPlay session is closed')); return; }
      const timer = setTimeout(() => {
        this.waiter = undefined;
        reject(new Unreachable(`The box didn't answer ${what} in time`));
      }, REPLY_TIMEOUT_MS);
      this.waiter = {
        cseq,
        resolve: reply => {
          clearTimeout(timer);
          const status = statusOf(reply.startLine);
          if (status === undefined) reject(new ProtocolError(`The box sent an invalid status for ${what}`));
          else if (status < 200 || status >= 300) reject(refusal(status));
          else resolve(reply);
        },
        reject: error => { clearTimeout(timer); reject(error); },
      };
      const data = this.control ? this.control.encrypt(plain) : plain;
      socket.write(data, error => { if (error) this.fail(fromSocketError(error)); });
    }));
    this.queue = turn.catch(() => {});
    return turn;
  }

  private onData(data: Buffer): void {
    if (this.closed) return;
    try {
      this.received = this.received.length ? Buffer.concat([this.received, data]) : data;
      if (this.control) {
        const { plaintext, rest } = this.control.decryptAvailable(this.received);
        this.received = rest;
        this.plaintext = this.plaintext.length ? Buffer.concat([this.plaintext, plaintext]) : plaintext;
      } else {
        if (!this.waiter) throw new ProtocolError('Unexpected plaintext on the AirPlay control connection');
        this.plaintext = this.plaintext.length ? Buffer.concat([this.plaintext, this.received]) : this.received;
        this.received = Buffer.alloc(0);
      }
      while (this.plaintext.length && !this.closed) {
        const reply = parseHTTPMessage(this.plaintext, this.control ? MAX_RTSP_BODY : MAX_PAIRING_MESSAGE);
        if (!reply) return;
        this.plaintext = this.plaintext.subarray(reply.totalSize);
        const waiter = this.waiter;
        if (!this.control && this.plaintext.length) throw new ProtocolError('Unexpected bytes after a plaintext AirPlay reply');
        if (!waiter || (waiter.cseq !== undefined && reply.headers.cseq !== waiter.cseq)) continue;
        this.waiter = undefined;
        waiter.resolve(reply);
      }
    } catch (error) {
      this.fail(error instanceof AppleHomeError ? error : new ProtocolError('Unreadable AirPlay data', { cause: error }));
    }
  }

  /** Session URI for SETUP and RECORD. */
  private get rtspUri(): string {
    return `rtsp://${hostForURL(this.localAddress)}/${this.sessionId}`;
  }

  /** SETUP as a remote control only; the box answers with the event channel's port. */
  private async openEventChannel(): Promise<void> {
    const macAddress = randomBytes(6).toString('hex').match(/../g)!.join(':').toUpperCase();
    const reply = await this.request('SETUP', this.rtspUri, { 'Content-Type': 'application/x-apple-binary-plist' }, bplistCreator({
      isRemoteControlOnly: true,
      timingProtocol: 'None',
      sessionUUID: randomUUID().toUpperCase(),
      deviceID: macAddress,
      macAddress,
      model: 'iPhone14,3',
      name: this.options.name,
      osName: 'iPhone OS',
      osVersion: '17.0',
      osBuildVersion: '21A5248v',
      sourceVersion: '550.10',
    }));
    const eventPort = plistOf(reply.body)?.get('eventPort');
    if (eventPort === undefined) return;
    if (!isBoxPort(eventPort)) throw new ProtocolError('The box named an event port outside its range');
    const events = this.events = new EventChannel();
    events.on('close', (reason: Error) => this.fail(reason));
    await events.open(this.peerAddress, eventPort, this.secret!, EVENT_KEYS, this.setupAbort.signal);
  }

  /** SETUP for an MRP data stream; its keys come from a seed this side picks. */
  private async openDataChannel(): Promise<void> {
    // The seed goes in the plist as an integer; bplist-creator truncates beyond 2^31 - 1.
    const seed = Math.floor(Math.random() * 0x7fffffff);
    const reply = await this.request('SETUP', this.rtspUri, { 'Content-Type': 'application/x-apple-binary-plist' }, bplistCreator({
      streams: [{
        type: 130,
        controlType: 2,
        channelID: randomUUID().toUpperCase(),
        seed,
        clientUUID: randomUUID().toUpperCase(),
        wantsDedicatedSocket: true,
        clientTypeUUID: DATA_CHANNEL_TYPE_UUID,
      }],
    }));
    const streams = plistOf(reply.body)?.get('streams');
    const first = Array.isArray(streams) ? streams[0] : undefined;
    const named = first instanceof Map ? first.get('dataPort') : undefined;
    const dataPort = named ?? this.port;
    if (!isBoxPort(dataPort)) throw new ProtocolError('The box named a data port outside its range');
    const data = this.data = new DataChannel();
    data.on('close', (reason: Error) => this.fail(reason));
    data.on('message', (message: Buffer) => { if (!this.closed) this.emit('message', message); });
    await data.open(this.peerAddress, dataPort, this.secret!, dataKeys(seed), this.setupAbort.signal);
  }

  /** POST /feedback, at most one at a time; no answer ends the session. */
  private feedbackInFlight = false;
  private sendFeedback(): void {
    if (this.feedbackInFlight || this.closed) return;
    this.feedbackInFlight = true;
    this.request('POST', '/feedback')
      .catch(error => this.fail(error))
      .finally(() => { this.feedbackInFlight = false; });
  }

  /** End the session for a reason from the box or the network; emits `close` with it. */
  private fail(reason: unknown): void {
    if (this.closed) return;
    const error = reason instanceof Error ? reason : new Error(String(reason));
    this.shutDown(error);
    this.log.debug('AirPlay session ended', { reason: error.message });
    this.emit('close', error);
  }

  /** End the session on this side. Idempotent; emits nothing. */
  close(): void {
    if (this.closed) return;
    this.shutDown(new Closed('The AirPlay session is closed'));
  }

  private shutDown(reason: Error): void {
    this.closed = true;
    this.setupAbort.abort();
    if (this.feedback) clearInterval(this.feedback);
    this.feedback = undefined;
    this.waiter?.reject(reason);
    this.waiter = undefined;
    this.data?.close();
    this.events?.close();
    this.socket?.destroy();
    this.socket = undefined;
    this.control = undefined;
    this.secret = undefined;
    this.received = this.plaintext = Buffer.alloc(0);
  }
}

/** A binary plist body's top dictionary, or undefined where it has none or can't be read. */
function plistOf(body: Buffer): Map<string, PlistValue> | undefined {
  if (!body.length) return undefined;
  const top = parsePlist(body, PLIST_WORK);
  return top instanceof Map ? top : undefined;
}
