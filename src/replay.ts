/**
 * Replaying a recorded session: the box's side comes from the recording, and the library's own
 * link and player run on it as they would on the network. Each request the library sends is
 * matched to the next recorded one like it; what the box sent after that comes back, with reply
 * ids rewritten to the new request's.
 */
import { EventEmitter } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import { CompanionLink } from './companion/link.js';
import { MrpSession, type MrpTransport } from './mrp/session.js';
import { MrpPlayer } from './mrp/player.js';
import { MRPMessage, MessageType } from './mrp/messages.js';
import { fromJson, type Recorded } from './record.js';
import { Closed, Refused, Unreachable } from './errors.js';
import { kindOf } from './models.js';
import type { CompanionChannel, CompanionEvent } from './companion/connection.js';
import type { OpackDict, OpackValue } from './companion/opack.js';
import type { ProtocolMessage } from './mrp/types.js';
import type { Playing, Power, VolumeSteps } from './types.js';

/** A recording of one or both channels, as `check --record` writes it. */
export interface RecordingFile {
  /** The box: its model and software version, as it announces them. */
  box: { model: string; version: string };
  entries: Recorded[];
  /** What the library made of it, to compare a replay against. */
  expected?: ReplayResult;
}

export interface ReplayResult {
  link?: { power: Power; volume: VolumeSteps; controls: number | null };
  player?: { power: Power; playing: Playing; volume?: number | null; closed: string | null };
}

/** The recorded messages of one channel, split where the library spoke. */
function turns(entries: Recorded[], channel: Recorded['channel']): { sent?: unknown; answers: unknown[]; times: number[] }[] {
  const out: { sent?: unknown; answers: unknown[]; times: number[] }[] = [{ answers: [], times: [] }];
  for (const entry of entries) {
    if (entry.channel !== channel) continue;
    const message = fromJson(entry.message);
    if (entry.direction === 'out') out.push({ sent: message, answers: [], times: [] });
    else {
      out.at(-1)!.answers.push(message);
      out.at(-1)!.times.push(entry.at);
    }
  }
  return out;
}

/** The box's side of a recorded Companion session. */
export class ReplayCompanion extends EventEmitter implements CompanionChannel {
  private readonly turns: ReturnType<typeof turns>;
  private next = 1;
  private closed = false;

  constructor(entries: Recorded[]) {
    super();
    this.turns = turns(entries, 'companion');
  }

  /** Events the box sent before the library said anything. */
  begin(): void {
    for (const answer of this.turns[0]!.answers) this.deliver(answer as OpackDict);
  }

  /** The next recorded turn where the library sent `identifier`, and what came back. */
  private take(identifier: string): ReturnType<typeof turns>[number] | undefined {
    for (let at = this.next; at < this.turns.length; at++) {
      if ((this.turns[at]!.sent as OpackDict).get('_i') === identifier) {
        this.next = at + 1;
        return this.turns[at];
      }
    }
    return undefined;
  }

  sendRequest(identifier: string, _content: OpackDict): Promise<OpackDict> {
    if (this.closed) return Promise.reject(new Closed('Replay closed'));
    const turn = this.take(identifier);
    if (!turn) return Promise.reject(new Unreachable(`The recording has no ${identifier}`));
    const id = (turn.sent as OpackDict).get('_x');
    let reply = this.deliverAnswers(turn.answers, id);
    if (identifier === 'FetchAttentionState') {
      // A command can be sent while the power check is still waiting for its reply.
      while (!reply && this.next < this.turns.length) {
        const later = this.turns[this.next]!;
        if ((later.sent as OpackDict).get('_i') === 'FetchAttentionState') break;
        this.next++;
        reply = this.deliverAnswers(later.answers, id);
      }
    }
    if (!reply) return Promise.reject(new Unreachable(`The recording has no answer to ${identifier}`));
    if (reply.has('_em')) return Promise.reject(new Refused(`The box refused ${identifier}: ${String(reply.get('_em'))}`));
    return Promise.resolve(reply);
  }

  /** Replay later power checks and events in the order they were recorded. */
  async finish(poll: () => Promise<void>): Promise<void> {
    while (this.next < this.turns.length) {
      const turn = this.turns[this.next]!;
      const at = this.next;
      if (!this.closed && (turn.sent as OpackDict).get('_i') === 'FetchAttentionState') {
        await poll(); // The link's request consumes this turn.
        if (this.next !== at) continue;
      }
      this.next++;
      for (const answer of turn.answers as OpackDict[]) this.deliver(answer);
    }
  }

  sendMessage(identifier: string): void {
    const answers = this.take(identifier)?.answers ?? [];
    for (const answer of answers as OpackDict[]) this.deliver(answer);
  }

  private deliverAnswers(answers: unknown[], id: OpackValue | undefined): OpackDict | undefined {
    let reply: OpackDict | undefined;
    for (const answer of answers as OpackDict[]) {
      if (answer.get('_t') === 3 && answer.get('_x') === id && !reply) reply = answer;
      else this.deliver(answer);
    }
    return reply;
  }

  private deliver(message: OpackDict): void {
    if (this.closed || message.get('_t') === 3) return;
    const identifier = message.get('_i');
    this.emit('event', { identifier: typeof identifier === 'string' ? identifier : undefined, data: message } satisfies CompanionEvent);
  }

  close(): void {
    this.closed = true;
  }
}

/** The box's side of a recorded MRP session. */
export class ReplayMrp extends EventEmitter implements MrpTransport {
  private readonly turns: ReturnType<typeof turns>;
  private readonly artworkRequests = new Set<string>();
  /** Each recorded request's identifier, as the replayed request carries it. */
  private readonly identifiers = new Map<string, string>();
  private next = 1;
  private nextRequest = 1;
  private finishing = false;
  private closed = false;

  constructor(entries: Recorded[]) {
    super();
    this.turns = turns(entries, 'mrp');
    for (const turn of this.turns) {
      const sent = turn.sent as ProtocolMessage | undefined;
      if (sent?.identifier && sent['.playbackQueueRequestMessage']?.artworkWidth) {
        this.artworkRequests.add(sent.identifier);
      }
    }
  }

  async send(data: Buffer): Promise<void> {
    if (this.closed) throw new Closed('Replay closed');
    const sent = MRPMessage.decode(data);
    for (let at = Math.max(this.next, this.nextRequest); at < this.turns.length; at++) {
      const recorded = this.turns[at]!.sent as ProtocolMessage;
      if (recorded.type !== sent.type) continue;
      this.nextRequest = at + 1;
      if (recorded.identifier !== undefined && sent.identifier !== undefined) this.identifiers.set(recorded.identifier, sent.identifier);
      // During finish, only the delivery loop advances through recorded messages.
      if (!this.finishing) {
        this.next = at + 1;
        const answers = this.turns[at]!.answers as ProtocolMessage[];
        queueMicrotask(() => { for (const answer of answers) this.deliver(answer); });
      }
      return;
    }
    if (sent.identifier) {
      const type = MessageType[sent.type ?? -1] ?? sent.type ?? 'unknown';
      queueMicrotask(() => {
        if (this.closed) return;
        this.emit('message', MRPMessage.encode({
          type: sent.type, // The DeviceInfo waiter matches by type.
          identifier: sent.identifier,
          errorCode: 1,
          errorDescription: `The recording has no MRP ${type} request`,
        }));
      });
    }
  }

  private deliver(answer: ProtocolMessage): void {
    if (this.closed) return;
    const identifier = answer.identifier === undefined ? undefined : this.identifiers.get(answer.identifier);
    this.emit('message', MRPMessage.encode(identifier === undefined ? answer : { ...answer, identifier }));
  }

  /**
   * Everything the box sent after the library's last request; with `wait`, each message once
   * `wait` resolves for the time it came, in ms from the recording's start.
   */
  async finish(wait?: (at: number) => Promise<void>): Promise<void> {
    this.finishing = true;
    while (!this.closed && this.next < this.turns.length) {
      const { answers, times } = this.turns[this.next++]!;
      for (const [index, answer] of (answers as ProtocolMessage[]).entries()) {
        // Live artwork requests consume their own replies without applying them as state.
        if (answer.identifier && this.artworkRequests.has(answer.identifier)) continue;
        if (wait) await wait(times[index]!);
        this.deliver(answer);
      }
      // Let the player handle replies and send any follow-up before delivering the next turn.
      await setImmediate();
    }
  }

  close(): void {
    this.closed = true;
  }
}

const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

/** What the library's link and player make of a recording. */
export async function replay(entries: Recorded[], info = { name: 'Box', model: 'AppleTV14,1' }): Promise<ReplayResult> {
  const result: ReplayResult = {};
  if (entries.some(entry => entry.channel === 'companion')) {
    const channel = new ReplayCompanion(entries);
    const link = new CompanionLink(channel, 60_000);
    channel.begin();
    await link.start({ clientId: 'client', clientDeviceId: '02:00:00:00:00:01', ...info });
    await channel.finish(() => link.ask());
    await settle();
    result.link = { power: link.power, volume: link.volume, controls: link.controls };
    link.close();
  }
  if (entries.some(entry => entry.channel === 'mrp')) {
    const transport = new ReplayMrp(entries);
    const session = new MrpSession(transport, { clientId: 'client', name: 'Replay' });
    const player = new MrpPlayer(session, kindOf(info.model) === 'homepod');
    let closed: string | null = null;
    player.on('close', reason => { closed = reason; });
    await player.start().catch(error => { closed ??= error instanceof Error ? error.name : String(error); });
    await settle();
    await transport.finish();
    result.player = { power: player.power, playing: player.playing, volume: player.volume, closed };
    player.close();
  }
  return result;
}

