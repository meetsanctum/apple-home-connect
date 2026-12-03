/**
 * AirPlay's event channel: the box sends RTSP requests on it and this side answers each with
 * 200 OK. Its keys are named from the box's side, so they are swapped here.
 */
import { EncryptedChannel } from './channel.js';
import { parseHTTPMessage } from './http-message.js';
import { MAX_RTSP_BODY } from '../limits.js';
import { AppleHomeError, ProtocolError } from '../errors.js';

export const EVENT_KEYS = { salt: 'Events-Salt', output: 'Events-Read-Encryption-Key', input: 'Events-Write-Encryption-Key' };

export class EventChannel extends EncryptedChannel {
  private pending: Buffer = Buffer.alloc(0);

  constructor() {
    super('event');
  }

  protected receive(plaintext: Buffer): void {
    this.pending = this.pending.length ? Buffer.concat([this.pending, plaintext]) : plaintext;
    try {
      while (this.pending.length && !this.closed) {
        const request = parseHTTPMessage(this.pending, MAX_RTSP_BODY);
        if (!request) return;
        this.pending = this.pending.subarray(request.totalSize);
        const headers = ['Content-Length: 0', 'Audio-Latency: 0'];
        if (request.headers.server) headers.push(`Server: ${request.headers.server}`);
        if (request.headers.cseq) headers.push(`CSeq: ${request.headers.cseq}`);
        this.write(Buffer.from(`RTSP/1.0 200 OK\r\n${headers.join('\r\n')}\r\n\r\n`)).catch(() => {});
      }
    } catch (error) {
      this.fail(error instanceof AppleHomeError ? error : new ProtocolError('Unreadable event request', { cause: error }));
    }
  }
}
