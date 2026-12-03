/** Starting a Companion link where the box leaves its TV Remote session unanswered, and a lost pairing's proof. */
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { CompanionLink } from '../companion/link.js';
import type { CompanionChannel } from '../companion/connection.js';
import type { OpackDict } from '../companion/opack.js';
import { Closed, PairingLost, Refused, Unreachable } from '../errors.js';

const info = { clientId: 'client', clientDeviceId: '02:00:00:00:00:01', name: 'Box', model: 'AppleTV14,1' };

/** A channel whose box answers TVRCSessionStart as `session` says, and everything else at once. */
class Channel extends EventEmitter implements CompanionChannel {
  readonly asked: string[] = [];

  constructor(private readonly session: (channel: Channel) => Promise<OpackDict>) {
    super();
  }

  sendRequest(identifier: string): Promise<OpackDict> {
    this.asked.push(identifier);
    if (identifier === 'TVRCSessionStart') return this.session(this);
    if (identifier === 'FetchAttentionState') return Promise.resolve(new Map([['_c', new Map([['state', 3]])]]));
    return Promise.resolve(new Map());
  }

  sendMessage = vi.fn<CompanionChannel['sendMessage']>();

  close(): void {}
}

describe('a TV Remote session the box leaves unanswered', () => {
  it('subscribes to power events and asks for power where the session request timed out', async () => {
    const channel = new Channel(() => Promise.reject(new Unreachable("The box didn't answer TVRCSessionStart in time")));
    const link = new CompanionLink(channel, 60_000);
    try {
      await link.start(info);
      expect(channel.asked).toEqual(['_systemInfo', 'TVRCSessionStart', 'FetchAttentionState']);
      expect(channel.sendMessage).toHaveBeenCalledWith('_interest', new Map([['_regEvents', ['SystemStatus', 'TVSystemStatus']]]));
      expect(link.power).toBe('on');
    } finally {
      link.close();
    }
  });

  it('goes on where the box refused it', async () => {
    const link = new CompanionLink(new Channel(() => Promise.reject(new Refused('No request handler'))), 60_000);
    try {
      await link.start(info);
      expect(link.power).toBe('on');
    } finally {
      link.close();
    }
  });

  it('fails where the connection dropped while it waited', async () => {
    // A dropped connection rejects what waits, then says it closed, as the connection does.
    const dropped = new Unreachable('read ECONNRESET');
    const channel = new Channel(async self => {
      await Promise.resolve();
      const rejected = Promise.reject(dropped);
      rejected.catch(() => {});
      self.emit('close', dropped);
      return rejected;
    });
    const link = new CompanionLink(channel, 60_000);
    await expect(link.start(info)).rejects.toBe(dropped);
    expect(channel.asked).not.toContain('FetchAttentionState');
  });

  it('fails where the link was closed while it waited', async () => {
    const link = new CompanionLink(new Channel(() => Promise.reject(new Closed('Companion closed'))), 60_000);
    await expect(link.start(info)).rejects.toThrow(Closed);
  });
});

it('takes a lost pairing as unproven unless it says otherwise', () => {
  expect(new PairingLost('gone').proven).toBe(false);
  expect(new PairingLost('gone', { proven: true }).proven).toBe(true);
});
