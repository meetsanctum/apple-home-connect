/** One encrypted AirPlay socket beside the control connection: the event channel or the data channel. */
import { EventEmitter } from 'node:events';
import type { Socket } from 'node:net';
import { connectSocket } from '../net.js';
import { HAPSession } from '../util/hap-session.js';
import { hkdfSha512 } from '../util/crypto.js';
import { AppleHomeError, Closed, ProtocolError, Unreachable, fromSocketError } from '../errors.js';

/** The salt and key names one channel's keys come from. */
export interface ChannelKeys {
  salt: string;
  /** The key this side encrypts with, and the one it decrypts with. */
  output: string;
  input: string;
}

/**
 * A socket whose traffic is HAP-encrypted with keys from the session's shared secret. Subclasses
 * read the plaintext. Emits `close` with the reason, once, when the socket ends for any reason
 * but `close()`.
 */
export abstract class EncryptedChannel extends EventEmitter {
  private socket?: Socket;
  private session?: HAPSession;
  private sealed: Buffer = Buffer.alloc(0);
  protected closed = false;

  constructor(private readonly name: string) {
    super();
  }

  /** @throws Unreachable, or Closed when `signal` cancels it */
  async open(host: string, port: number, secret: Buffer, keys: ChannelKeys, signal?: AbortSignal): Promise<void> {
    const output = await hkdfSha512(secret, keys.salt, keys.output, 32);
    const input = await hkdfSha512(secret, keys.salt, keys.input, 32);
    const socket = await connectSocket(host, port, undefined, signal);
    if (this.closed) { socket.destroy(); throw new Closed('Closed while connecting'); }
    this.socket = socket;
    this.session = new HAPSession(output, input);
    socket.on('data', (data: Buffer) => this.onData(data));
    socket.on('error', error => this.fail(fromSocketError(error)));
    socket.on('close', () => this.fail(new Unreachable(`The box closed the ${this.name} channel`)));
  }

  /** Encrypt and send. */
  protected write(plaintext: Buffer): Promise<void> {
    const socket = this.socket;
    const session = this.session;
    if (!socket || !session || this.closed) return Promise.reject(new Closed(`The ${this.name} channel is closed`));
    return new Promise((resolve, reject) => {
      socket.write(session.encrypt(plaintext), error => {
        if (!error) { resolve(); return; }
        const reason = fromSocketError(error);
        this.fail(reason);
        reject(reason);
      });
    });
  }

  /** Takes each run of decrypted bytes. */
  protected abstract receive(plaintext: Buffer): void;

  private onData(data: Buffer): void {
    if (this.closed || !this.session) return;
    try {
      this.sealed = this.sealed.length ? Buffer.concat([this.sealed, data]) : data;
      const { plaintext, rest } = this.session.decryptAvailable(this.sealed);
      this.sealed = rest;
      if (plaintext.length) this.receive(plaintext);
    } catch (error) {
      this.fail(error instanceof AppleHomeError ? error : new ProtocolError(`Unreadable data on the ${this.name} channel`, { cause: error }));
    }
  }

  /** End the channel for a reason from the box or the network. */
  protected fail(reason: unknown): void {
    if (this.closed) return;
    this.shutDown();
    this.emit('close', reason instanceof Error ? reason : new Error(String(reason)));
  }

  /** End the channel on this side; emits nothing. */
  close(): void {
    if (this.closed) return;
    this.shutDown();
  }

  private shutDown(): void {
    this.closed = true;
    this.socket?.destroy();
    this.socket = undefined;
    this.session = undefined;
    this.sealed = Buffer.alloc(0);
  }
}
