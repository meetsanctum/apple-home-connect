/** The Companion link's checks and power, with a channel the test answers for the box. */
import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { CompanionLink } from '../link.js';
import type { CompanionChannel, CompanionEvent } from '../connection.js';
import type { OpackDict, OpackValue } from '../opack.js';
import { Refused, Unreachable } from '../../errors.js';

type Answer = (content: OpackDict) => Promise<OpackDict>;

class TestChannel extends EventEmitter implements CompanionChannel {
  answers = new Map<string, Answer>([
    ['_systemInfo', async () => new Map()],
    ['TVRCSessionStart', async () => new Map()],
    ['FetchAttentionState', async () => new Map([['_c', new Map([['state', 3]])]])],
  ]);
  closed = false;
  sendRequest(identifier: string, content: OpackDict): Promise<OpackDict> {
    const answer = this.answers.get(identifier);
    return answer ? answer(content) : Promise.reject(new Refused('No request handler'));
  }
  sendMessage(): void {}
  close(): void { this.closed = true; }
  event(identifier: string, content: OpackDict): void {
    this.emit('event', { identifier, data: new Map<OpackValue, OpackValue>([['_i', identifier], ['_c', content]]) } satisfies CompanionEvent);
  }
}

const info = { clientId: 'client', clientDeviceId: '02:00:00:00:00:01', name: 'Box', model: 'AppleTV14,1' };
afterEach(() => { vi.useRealTimers(); });

it('closes after two missed checks once the box has answered', async () => {
  vi.useFakeTimers();
  const channel = new TestChannel();
  const link = new CompanionLink(channel, 60_000);
  let closes = 0;
  link.on('close', () => closes++);
  await link.start(info);
  channel.answers.set('FetchAttentionState', () => Promise.reject(new Unreachable('no answer')));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(closes).toBe(0);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(closes).toBe(1);
  expect(channel.closed).toBe(true);
});

it('stays open where the box never answers the check', async () => {
  vi.useFakeTimers();
  const channel = new TestChannel();
  channel.answers.set('FetchAttentionState', () => Promise.reject(new Unreachable('no answer')));
  const link = new CompanionLink(channel, 60_000);
  let closes = 0;
  link.on('close', () => closes++);
  await link.start(info);
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  expect(closes).toBe(0);
  link.close();
});

it('takes an error reply as an answer', async () => {
  vi.useFakeTimers();
  const channel = new TestChannel();
  channel.answers.set('FetchAttentionState', () => Promise.reject(new Refused('No request handler')));
  const link = new CompanionLink(channel, 60_000);
  let closes = 0;
  link.on('close', () => closes++);
  await link.start(info);
  expect(link.power).toBe('unknown');
  channel.answers.set('FetchAttentionState', () => Promise.reject(new Unreachable('no answer')));
  await vi.advanceTimersByTimeAsync(2 * 60_000);
  expect(closes).toBe(1);
});

it('keeps a power event that arrives while the check waits', async () => {
  const channel = new TestChannel();
  let release!: () => void;
  const link = new CompanionLink(channel, 60_000);
  await link.start(info);
  expect(link.power).toBe('on');
  // The next check's answer is older than the event that comes before it.
  channel.answers.set('FetchAttentionState', () => new Promise(resolve => { release = () => resolve(new Map([['_c', new Map([['state', 3]])]])); }));
  const check = link.ask();
  channel.event('SystemStatus', new Map([['state', 1]]));
  release();
  await check;
  expect(link.power).toBe('off');
  link.close();
});

it('waits for the pending power check before starting another', async () => {
  vi.useFakeTimers();
  const channel = new TestChannel();
  const link = new CompanionLink(channel, 1000);
  await link.start(info);
  let resolve!: (reply: OpackDict) => void;
  const reply = new Promise<OpackDict>(done => { resolve = done; });
  const ask = vi.fn(() => reply);
  channel.answers.set('FetchAttentionState', ask);
  await vi.advanceTimersByTimeAsync(3000);
  expect(ask).toHaveBeenCalledTimes(1);
  resolve(new Map([['_c', new Map([['state', 1]])]]));
  await vi.advanceTimersByTimeAsync(1000);
  expect(ask).toHaveBeenCalledTimes(2);
  expect(link.power).toBe('off');
  link.close();
});

it('goes on where the box refuses TVRCSessionStart, as older boxes do', async () => {
  const channel = new TestChannel();
  channel.answers.delete('TVRCSessionStart');
  const link = new CompanionLink(channel, 60_000);
  await link.start(info);
  expect(link.power).toBe('on');
  link.close();
});

it('rejects startup where the box stops answering after the introduction', async () => {
  const channel = new TestChannel();
  const timeout = new Unreachable('no answer');
  const introduce = vi.fn<Answer>().mockResolvedValueOnce(new Map()).mockRejectedValue(timeout);
  channel.answers.set('_systemInfo', introduce);
  channel.answers.set('TVRCSessionStart', () => Promise.reject(timeout));
  channel.answers.set('FetchAttentionState', () => Promise.reject(timeout));
  const link = new CompanionLink(channel, 60_000);
  try {
    await expect(link.start(info)).rejects.toBe(timeout);
    expect(introduce).toHaveBeenCalledTimes(2);
  } finally {
    link.close();
  }
});

it('continues startup where the box replies to the reachability check with a refusal', async () => {
  const channel = new TestChannel();
  const timeout = new Unreachable('no answer');
  const introduce = vi.fn<Answer>().mockResolvedValueOnce(new Map()).mockRejectedValue(new Refused('Already introduced'));
  channel.answers.set('_systemInfo', introduce);
  channel.answers.set('TVRCSessionStart', () => Promise.reject(timeout));
  channel.answers.set('FetchAttentionState', () => Promise.reject(timeout));
  const link = new CompanionLink(channel, 60_000);
  try {
    await link.start(info);
    expect(introduce).toHaveBeenCalledTimes(2);
    expect(link.power).toBe('unknown');
  } finally {
    link.close();
  }
});

it('reads missing or odd media-control flags as none', async () => {
  const channel = new TestChannel();
  const link = new CompanionLink(channel, 60_000);
  await link.start(info);
  channel.event('_iMC', new Map([['_mcF', 'x']]));
  expect(link.controls).toBe(0);
  expect(link.volume).toBe('unknown');
  link.close();
});
