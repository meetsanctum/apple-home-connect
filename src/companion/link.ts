/**
 * A Companion link to one box: power from its system status, volume steps and media controls
 * from its media-control flags, and the buttons for wake, sleep and volume.
 */
import { EventEmitter } from 'node:events';
import type { CompanionChannel, CompanionEvent } from './connection.js';
import type { OpackDict, OpackValue } from './opack.js';
import { Closed, Refused, Unreachable } from '../errors.js';
import type { Link, Power, VolumeSteps } from '../types.js';

/** `_hidC` button codes. */
const BUTTON = { volumeUp: 8, volumeDown: 9, sleep: 12, wake: 13 } as const;

/** `_mcF` media-control flags. */
export const CONTROL = { play: 0x1, pause: 0x2, next: 0x4, previous: 0x8, volume: 0x100 } as const;

/** What the client says of itself in `_systemInfo`. */
export interface SystemInfo {
  /** The pairing's client id. */
  clientId: string;
  /** The id this client gives the box, as a MAC address. */
  clientDeviceId: string;
  /** The box's own name and model, which the TV Remote app sends too. */
  name: string;
  model: string;
}

/** SystemStatus' `state`: 1 asleep; 2 screensaver, 3 awake and 4 idle are all on. */
function powerOf(state: OpackValue | undefined): Power {
  if (state === 1) return 'off';
  if (state === 2 || state === 3 || state === 4) return 'on';
  return 'unknown';
}

/** Volume steps are known missing only where the flags say what else plays: idle, a box may say nothing. */
function volumeOf(controls: number | null): VolumeSteps {
  if (controls === null) return 'unknown';
  if (controls & CONTROL.volume) return 'available';
  return controls & (CONTROL.play | CONTROL.pause | CONTROL.next | CONTROL.previous) ? 'unavailable' : 'unknown';
}

const content = (message: OpackDict): OpackValue | undefined => message.get('_c');

export class CompanionLink extends EventEmitter implements Link {
  power: Power = 'unknown';
  controls: number | null = null;
  private check?: NodeJS.Timeout;
  private checking = false;
  private ended = false;
  /** Power events seen; an answer that crossed one is older than it. */
  private powerEvents = 0;
  /** Whether the box has answered the check once; some never do, even on a usable connection. */
  private answers = false;
  private misses = 0;

  constructor(
    private readonly channel: CompanionChannel,
    private readonly checkEveryMs: number,
    private readonly missesToClose = 2,
  ) {
    super();
    channel.on('event', event => this.onEvent(event));
    channel.on('close', () => this.end());
  }

  get volume(): VolumeSteps {
    return volumeOf(this.controls);
  }

  /** Whether it has closed, on either side. */
  get closed(): boolean {
    return this.ended;
  }

  /**
   * Introduce this client and subscribe to what it reports.
   * @throws Refused where the box turns down `_systemInfo`, Unreachable, Closed
   */
  async start(info: SystemInfo): Promise<void> {
    // Without it a box answers power requests with "No request handler". It sends a client's
    // events only to the newest session with its id, so each client gives its own.
    await this.channel.sendRequest('_systemInfo', new Map<OpackValue, OpackValue>([
      ['_bf', 0], ['_cf', 512], ['_clFl', 128], ['_i', info.clientDeviceId.replaceAll(':', '').toLowerCase()],
      ['_idsID', info.clientId], ['_pubID', info.clientDeviceId], ['_sf', 256], ['_sv', '170.18'],
      ['model', info.model], ['name', info.name],
    ]));
    this.channel.sendMessage('_interest', new Map([['_regEvents', ['_iMC']]]));
    // tvOS 26.4 and later drop power requests until a TV Remote session starts; older boxes
    // refuse the message, and some leave it unanswered. A link that closed while it waited has
    // ended: that ends the start too.
    const sessionTimedOut = await this.channel.sendRequest('TVRCSessionStart', new Map([['ProtocolVersionKey', '1.2']])).then(
      () => false,
      error => {
        if (error instanceof Refused) return false;
        if (error instanceof Unreachable && !this.ended) return true;
        throw error;
      },
    );
    this.channel.sendMessage('_interest', new Map([['_regEvents', ['SystemStatus', 'TVSystemStatus']]]));
    await this.ask();
    // A box that answers neither has most likely stopped answering at all: a link to it would
    // never hear from it, and the power checks can't close a link that never answered them.
    if (sessionTimedOut && !this.answers && !this.ended) throw new Unreachable("The box answered neither its TV Remote session nor its power");
    if (this.ended) throw new Unreachable('The box closed the link while it opened');
    this.check = setInterval(() => void this.ask(), this.checkEveryMs);
    this.check.unref?.();
  }

  /**
   * Ask the box's power: the answer brings it up to date, and a box that stops answering while
   * its TCP connection stays open is found and closed.
   */
  async ask(): Promise<void> {
    if (this.ended || this.checking) return;
    this.checking = true;
    const events = this.powerEvents;
    try {
      const reply = await this.channel.sendRequest('FetchAttentionState', new Map());
      if (this.ended) return;
      this.answers = true;
      this.misses = 0;
      const answer = content(reply);
      // A power event can arrive while the request waits, or with its answer: it's newer.
      if (answer instanceof Map && events === this.powerEvents) this.setPower(powerOf(answer.get('state')));
    } catch (error) {
      if (this.ended) return;
      if (error instanceof Unreachable) {
        if (this.answers && ++this.misses >= this.missesToClose) this.end();
        return;
      }
      // An error reply, such as tvOS 26's "No request handler", is an answer.
      if (error instanceof Refused) this.answers = true;
      this.misses = 0;
    } finally {
      this.checking = false;
    }
  }

  private onEvent(event: CompanionEvent): void {
    if (this.ended) return;
    const body = content(event.data);
    if (event.identifier === 'SystemStatus' || event.identifier === 'TVSystemStatus') {
      if (!(body instanceof Map)) return;
      this.powerEvents++;
      this.setPower(powerOf(body.get('state')));
    } else if (event.identifier === '_iMC') {
      const flags = body instanceof Map ? body.get('_mcF') : undefined;
      const controls = typeof flags === 'number' && Number.isInteger(flags) && flags >= 0 ? flags : 0;
      if (controls === this.controls) return;
      this.controls = controls;
      this.emit('change');
    }
  }

  private setPower(power: Power): void {
    if (power === this.power) return;
    this.power = power;
    this.emit('change');
  }

  /** Press and release a button. @throws Refused, Unreachable, Closed */
  private async press(code: number): Promise<void> {
    if (this.ended) throw new Closed('The link is closed');
    for (const state of [1, 2]) {
      const reply = await this.channel.sendRequest('_hidC', new Map([['_hBtS', state], ['_hidC', code]]));
      const error = reply.get('_ec');
      if (error !== undefined && error !== 0) throw new Refused(`The box refused the button: error ${String(error)}`);
    }
  }

  wake = (): Promise<void> => this.press(BUTTON.wake);
  sleep = (): Promise<void> => this.press(BUTTON.sleep);
  volumeUp = (): Promise<void> => this.press(BUTTON.volumeUp);
  volumeDown = (): Promise<void> => this.press(BUTTON.volumeDown);

  private end(): void {
    if (this.ended) return;
    this.ended = true;
    if (this.check) clearInterval(this.check);
    this.check = undefined;
    this.channel.close();
    this.emit('close');
  }

  close(): void {
    if (this.ended) return;
    this.ended = true;
    if (this.check) clearInterval(this.check);
    this.check = undefined;
    this.channel.close();
  }
}
