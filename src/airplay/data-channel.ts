/**
 * AirPlay's data channel: DataStream frames, each a header and a property list whose data holds
 * MRP messages. Every `sync` frame from the box gets a `rply`.
 */
import { EncryptedChannel } from './channel.js';
import { buildDataStreamFrame, buildDataStreamReply, parseDataStreamFrame } from '../util/data-stream.js';
import { AppleHomeError, ProtocolError } from '../errors.js';

/** Keys for the data channel whose SETUP gave `seed`. */
export const dataKeys = (seed: number) => ({
  salt: `DataStream-Salt${seed}`,
  output: 'DataStream-Output-Encryption-Key',
  input: 'DataStream-Input-Encryption-Key',
});

/** Emits `message` with each MRP message's bytes, in the order they came. */
export class DataChannel extends EncryptedChannel {
  private pending: Buffer = Buffer.alloc(0);

  constructor() {
    super('data');
  }

  /** Send one MRP message in a frame of its own. */
  send(message: Buffer): Promise<void> {
    return this.write(buildDataStreamFrame(message));
  }

  protected receive(plaintext: Buffer): void {
    this.pending = this.pending.length ? Buffer.concat([this.pending, plaintext]) : plaintext;
    try {
      while (!this.closed) {
        const frame = parseDataStreamFrame(this.pending, 0);
        if (!frame) return;
        this.pending = this.pending.subarray(frame.totalSize);
        if (frame.messageType === 'sync') this.write(buildDataStreamReply(frame.seqno)).catch(() => {});
        for (const message of frame.protobufMessages) {
          if (this.closed) return;
          this.emit('message', message);
        }
      }
    } catch (error) {
      this.fail(error instanceof AppleHomeError ? error : new ProtocolError('Unreadable data frame', { cause: error }));
    }
  }
}
