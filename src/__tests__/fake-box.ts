/**
 * A fake Apple TV or HomePod on localhost that speaks the box's side of every protocol the
 * library uses: HAP pair-setup, transient pair-setup and pair-verify, Companion's frames and
 * OPACK, and AirPlay's control, event and data channels with MRP inside. Tests drive the library
 * against it end to end.
 */
import { createServer, type Server, type Socket } from 'node:net';
import { generateKeyPairSync, diffieHellman, randomBytes, sign, verify, type KeyObject } from 'node:crypto';
import { SRP, SrpServer } from 'fast-srp-hap';
import bplistCreator from 'bplist-creator';
import { parseBuffer } from 'bplist-parser';
import { TlvTag, tlvDecode, tlvEncode, type TlvData } from '../util/tlv.js';
import { hkdfSha512, ed25519PublicKeyFromRaw, x25519PublicKeyFromRaw } from '../util/crypto.js';
import { opened, sealed } from '../auth/setup.js';
import { FrameType, encodeFrame, parseFrames } from '../companion/framing.js';
import { CompanionSession } from '../companion/companion-session.js';
import { opackDecode, opackEncode, type OpackDict, type OpackValue } from '../companion/opack.js';
import { HAPSession } from '../util/hap-session.js';
import { buildDataStreamFrame, parseDataStreamFrame } from '../util/data-stream.js';
import { parseHTTPMessage, type ParsedHTTP } from '../airplay/http-message.js';
import { MRPMessage, MessageType } from '../mrp/messages.js';
import type { ProtocolMessage } from '../mrp/types.js';

const rawKey = (key: KeyObject, type: 'spki' | 'pkcs8'): Buffer =>
  Buffer.from(key.export({ type, format: 'der' } as never) as Buffer).subarray(-32);

/** Listen on a port a box may name for its channels: 49152 to 65535. */
export async function listenInBoxRange(server: Server): Promise<number> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const port = 49152 + Math.floor(Math.random() * 16384);
    const ok = await new Promise<boolean>(resolve => {
      const onError = (): void => resolve(false);
      server.once('error', onError);
      server.listen(port, '127.0.0.1', () => { server.off('error', onError); resolve(true); });
    });
    if (ok) return port;
  }
  throw new Error('No free port in the box range');
}

/** The box's side of HAP pairing, shared by AirPlay and Companion. */
export class FakeHap {
  readonly serverId = 'AA:BB:CC:DD:EE:FF';
  code = '1234';
  /** What pair-setup M2 answers with instead of SRP's values, such as MaxPeers (4). */
  setupError?: number;
  private readonly key: KeyObject;
  readonly publicKey: Buffer;
  /** Whether pair-verify refuses in M2, before signing, as a TV does with keys it doesn't know. */
  refuseBeforeSigning = false;
  /** Paired clients' public keys, by client id; `forget()` empties it. */
  readonly clients = new Map<string, Buffer>();
  /** The name each pairing gave in M5, by client id. */
  readonly names = new Map<string, string>();

  constructor() {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    this.publicKey = rawKey(publicKey, 'spki');
    this.key = privateKey;
  }

  forget(): void {
    this.clients.clear();
  }

  /** One pair-setup's state. */
  setup(): (body: Buffer) => Promise<Buffer> {
    let srp: SrpServer | undefined;
    let key: Buffer | undefined;
    return async body => {
      const tlv = tlvDecode(body);
      const step = tlv[TlvTag.SeqNo]?.[0];
      if (step === 1) {
        if (this.setupError !== undefined) return tlvEncode({ [TlvTag.SeqNo]: Buffer.from([2]), [TlvTag.Error]: Buffer.from([this.setupError]) });
        const salt = randomBytes(16);
        srp = new SrpServer(SRP.params.hap, salt, Buffer.from('Pair-Setup'), Buffer.from(this.code), randomBytes(32));
        return tlvEncode({ [TlvTag.SeqNo]: Buffer.from([2]), [TlvTag.Salt]: salt, [TlvTag.PublicKey]: srp.computeB() });
      }
      if (step === 3) {
        srp!.setA(tlv[TlvTag.PublicKey]!);
        try {
          srp!.checkM1(tlv[TlvTag.Proof]!);
        } catch {
          return tlvEncode({ [TlvTag.SeqNo]: Buffer.from([4]), [TlvTag.Error]: Buffer.from([2]) });
        }
        key = srp!.computeK();
        return tlvEncode({ [TlvTag.SeqNo]: Buffer.from([4]), [TlvTag.Proof]: srp!.computeM2() });
      }
      if (step === 5) {
        const encryption = await hkdfSha512(key!, 'Pair-Setup-Encrypt-Salt', 'Pair-Setup-Encrypt-Info', 32);
        const inner = tlvDecode(opened(encryption, 'PS-Msg05', tlv[TlvTag.EncryptedData]!, 'M5'));
        const id = inner[TlvTag.Identifier]!;
        const clientKey = inner[TlvTag.PublicKey]!;
        const signing = await hkdfSha512(key!, 'Pair-Setup-Controller-Sign-Salt', 'Pair-Setup-Controller-Sign-Info', 32);
        if (!verify(null, Buffer.concat([signing, id, clientKey]), ed25519PublicKeyFromRaw(clientKey), inner[TlvTag.Signature]!)) {
          return tlvEncode({ [TlvTag.SeqNo]: Buffer.from([6]), [TlvTag.Error]: Buffer.from([2]) });
        }
        this.clients.set(id.toString(), clientKey);
        const name = inner[TlvTag.Name];
        if (name) this.names.set(id.toString(), String((opackDecode(name) as OpackDict).get('name')));
        const accessory = await hkdfSha512(key!, 'Pair-Setup-Accessory-Sign-Salt', 'Pair-Setup-Accessory-Sign-Info', 32);
        const serverId = Buffer.from(this.serverId);
        const signature = sign(null, Buffer.concat([accessory, serverId, this.publicKey]), this.key);
        const reply = tlvEncode({ [TlvTag.Identifier]: serverId, [TlvTag.PublicKey]: this.publicKey, [TlvTag.Signature]: signature });
        return tlvEncode({ [TlvTag.SeqNo]: Buffer.from([6]), [TlvTag.EncryptedData]: sealed(encryption, 'PS-Msg06', reply) });
      }
      throw new Error(`Unexpected pair-setup step ${step}`);
    };
  }

  /** What a transient pair-setup answers with instead of SRP's values, in M2 or M4, as a HomePod's speaker access refuses. */
  transientError?: { step: 2 | 4; code: number };

  /**
   * One transient pair-setup, as a HomePod answers it: SRP with the fixed code 3939 and no keys
   * exchanged; `secret` is SRP's K once M4's proof is sent.
   */
  transient(): { step: (body: Buffer) => Buffer; secret?: Buffer } {
    let srp: SrpServer | undefined;
    const state: { step: (body: Buffer) => Buffer; secret?: Buffer } = { step: () => Buffer.alloc(0) };
    const refuse = (step: 2 | 4): Buffer | undefined => this.transientError?.step === step
      ? tlvEncode({ [TlvTag.SeqNo]: Buffer.from([step]), [TlvTag.Error]: Buffer.from([this.transientError.code]) })
      : undefined;
    state.step = body => {
      const tlv = tlvDecode(body);
      const step = tlv[TlvTag.SeqNo]?.[0];
      if (step === 1) {
        if (tlv[TlvTag.Flags]?.[0] !== 0x10) throw new Error('A transient pair-setup M1 carries the transient flag');
        const refused = refuse(2);
        if (refused) return refused;
        const salt = randomBytes(16);
        srp = new SrpServer(SRP.params.hap, salt, Buffer.from('Pair-Setup'), Buffer.from('3939'), randomBytes(32));
        return tlvEncode({ [TlvTag.SeqNo]: Buffer.from([2]), [TlvTag.Salt]: salt, [TlvTag.PublicKey]: srp.computeB() });
      }
      if (step === 3) {
        const refused = refuse(4);
        if (refused) return refused;
        srp!.setA(tlv[TlvTag.PublicKey]!);
        try {
          srp!.checkM1(tlv[TlvTag.Proof]!);
        } catch {
          return tlvEncode({ [TlvTag.SeqNo]: Buffer.from([4]), [TlvTag.Error]: Buffer.from([2]) });
        }
        state.secret = Buffer.from(srp!.computeK());
        return tlvEncode({ [TlvTag.SeqNo]: Buffer.from([4]), [TlvTag.Proof]: srp!.computeM2() });
      }
      throw new Error(`Unexpected transient pair-setup step ${step}`);
    };
    return state;
  }

  /** One pair-verify's state; `secret` is set once it succeeds. */
  verify(): { step: (body: Buffer) => Promise<Buffer>; secret?: Buffer } {
    const state: { step: (body: Buffer) => Promise<Buffer>; secret?: Buffer } = { step: async () => Buffer.alloc(0) };
    const { publicKey, privateKey } = generateKeyPairSync('x25519');
    const ours = rawKey(publicKey, 'spki');
    let theirs: Buffer | undefined;
    let shared: Buffer | undefined;
    let key: Buffer | undefined;
    state.step = async body => {
      const tlv: TlvData = tlvDecode(body);
      const step = tlv[TlvTag.SeqNo]?.[0];
      if (step === 1) {
        if (this.refuseBeforeSigning) return tlvEncode({ [TlvTag.SeqNo]: Buffer.from([2]), [TlvTag.Error]: Buffer.from([2]) });
        theirs = tlv[TlvTag.PublicKey]!;
        shared = diffieHellman({ privateKey, publicKey: x25519PublicKeyFromRaw(theirs) });
        key = await hkdfSha512(shared, 'Pair-Verify-Encrypt-Salt', 'Pair-Verify-Encrypt-Info', 32);
        const serverId = Buffer.from(this.serverId);
        const signature = sign(null, Buffer.concat([ours, serverId, theirs]), this.key);
        const inner = tlvEncode({ [TlvTag.Identifier]: serverId, [TlvTag.Signature]: signature });
        return tlvEncode({ [TlvTag.SeqNo]: Buffer.from([2]), [TlvTag.PublicKey]: ours, [TlvTag.EncryptedData]: sealed(key, 'PV-Msg02', inner) });
      }
      if (step === 3) {
        const inner = tlvDecode(opened(key!, 'PV-Msg03', tlv[TlvTag.EncryptedData]!, 'M3'));
        const id = inner[TlvTag.Identifier]!.toString();
        const clientKey = this.clients.get(id);
        if (!clientKey || !verify(null, Buffer.concat([theirs!, Buffer.from(id), ours]), ed25519PublicKeyFromRaw(clientKey), inner[TlvTag.Signature]!)) {
          return tlvEncode({ [TlvTag.SeqNo]: Buffer.from([4]), [TlvTag.Error]: Buffer.from([2]) });
        }
        state.secret = shared;
        return tlvEncode({ [TlvTag.SeqNo]: Buffer.from([4]) });
      }
      throw new Error(`Unexpected pair-verify step ${step}`);
    };
    return state;
  }
}

/** A Companion request's handler: the reply's content, or `{ _em }` to refuse it, or null to stay silent. */
export type CompanionHandler = (content: OpackDict) => OpackDict | { error: string } | null;

/** The box's Companion service. */
export class FakeCompanion {
  readonly hap: FakeHap;
  server = createServer(socket => this.accept(socket));
  port = 0;
  /** Power as FetchAttentionState and SystemStatus give it: 1 asleep, 3 awake. */
  attention = 3;
  /** Every request and message a client sent, in order. */
  readonly received: { identifier: string; content: OpackDict; type: number }[] = [];
  readonly handlers = new Map<string, CompanionHandler>([
    ['_systemInfo', () => new Map()],
    ['TVRCSessionStart', () => new Map()],
    ['FetchAttentionState', () => new Map([['state', this.attention]])],
    ['_hidC', () => new Map()],
  ]);
  private sessions = new Set<{ socket: Socket; session: CompanionSession }>();
  /** Whether pair-setup ends without M2, as a box does that won't show a code. */
  closeBeforeCode = false;
  /** Controls sent in the same write as the final pair-verify reply. */
  initialControls?: number;

  constructor(hap = new FakeHap()) {
    this.hap = hap;
  }

  async start(): Promise<this> {
    this.port = await listenInBoxRange(this.server);
    return this;
  }

  /** Send an event to every connected client. */
  event(identifier: string, content: OpackDict): void {
    const message = new Map<OpackValue, OpackValue>([['_i', identifier], ['_t', 1], ['_c', content]]);
    for (const { socket, session } of this.sessions) socket.write(session.encrypt(FrameType.E_OPACK, opackEncode(message)));
  }

  /** Drop every client's connection. */
  drop(): void {
    for (const { socket } of this.sessions) socket.destroy();
  }

  private accept(socket: Socket): void {
    let buffer: Buffer = Buffer.alloc(0);
    let setup: ((body: Buffer) => Promise<Buffer>) | undefined;
    let verifying: ReturnType<FakeHap['verify']> | undefined;
    let session: CompanionSession | undefined;
    let queue: Promise<unknown> = Promise.resolve();
    socket.on('error', () => {});
    socket.on('data', (data: Buffer) => {
      buffer = Buffer.concat([buffer, data]);
      queue = queue.then(async () => {
        if (session) {
          while (buffer.length >= 4) {
            const length = buffer.readUIntBE(1, 3);
            if (buffer.length < 4 + length) break;
            const header = buffer.subarray(0, 4);
            const payload = buffer.subarray(4, 4 + length);
            buffer = buffer.subarray(4 + length);
            this.handle(socket, session, opackDecode(session.decrypt(header, payload)) as OpackDict);
          }
          return;
        }
        const { frames, remainder } = parseFrames(buffer);
        buffer = remainder;
        for (const frame of frames) {
          const pd = (opackDecode(frame.payload) as OpackDict).get('_pd') as Buffer;
          if (frame.type === FrameType.PS_Start || frame.type === FrameType.PS_Next) {
            if (frame.type === FrameType.PS_Start) {
              if (this.closeBeforeCode) { socket.end(); return; }
              setup = this.hap.setup();
              // tvOS 27 sends an empty frame before M2.
              socket.write(encodeFrame(FrameType.PS_Next, Buffer.alloc(0)));
            }
            const reply = await setup!(pd);
            socket.write(encodeFrame(FrameType.PS_Next, opackEncode(new Map([['_pd', reply]]))));
          } else if (frame.type === FrameType.PV_Start || frame.type === FrameType.PV_Next) {
            if (frame.type === FrameType.PV_Start) verifying = this.hap.verify();
            const reply = await verifying!.step(pd);
            const verifyReply = encodeFrame(FrameType.PV_Next, opackEncode(new Map([['_pd', reply]])));
            let firstEvent: Buffer | undefined;
            if (verifying!.secret) {
              const output = await hkdfSha512(verifying!.secret, '', 'ServerEncrypt-main', 32);
              const input = await hkdfSha512(verifying!.secret, '', 'ClientEncrypt-main', 32);
              session = new CompanionSession(output, input);
              const entry = { socket, session };
              this.sessions.add(entry);
              socket.on('close', () => this.sessions.delete(entry));
              if (this.initialControls !== undefined) {
                const event = new Map<OpackValue, OpackValue>([['_i', '_iMC'], ['_t', 1], ['_c', new Map([['_mcF', this.initialControls]])]]);
                firstEvent = session.encrypt(FrameType.E_OPACK, opackEncode(event));
              }
            }
            socket.write(firstEvent ? Buffer.concat([verifyReply, firstEvent]) : verifyReply);
          }
        }
      }).catch(() => socket.destroy());
    });
  }

  private handle(socket: Socket, session: CompanionSession, message: OpackDict): void {
    const identifier = String(message.get('_i'));
    const type = Number(message.get('_t'));
    const content = (message.get('_c') as OpackDict | undefined) ?? new Map();
    this.received.push({ identifier, content, type });
    if (type !== 2) return;
    const handler = this.handlers.get(identifier);
    const answer = handler ? handler(content) : { error: 'No request handler' };
    if (answer === null) return;
    const reply = new Map<OpackValue, OpackValue>([['_t', 3], ['_x', message.get('_x')!]]);
    if ('error' in answer && typeof answer.error === 'string') reply.set('_em', answer.error);
    else reply.set('_c', answer as OpackDict);
    socket.write(session.encrypt(FrameType.E_OPACK, opackEncode(reply)));
  }

  async stop(): Promise<void> {
    this.drop();
    await new Promise<void>(resolve => this.server.close(() => resolve()));
  }
}

/** An MRP request's handler: messages to send back, each with the request's identifier unless it has its own. */
export type MrpHandler = (request: ProtocolMessage) => ProtocolMessage[];

type AirPlaySocket = 'control' | 'event' | 'data';

/** The box's AirPlay service: pairing, RTSP and the event and data channels, MRP inside. */
export class FakeAirPlay {
  readonly hap: FakeHap;
  server = createServer(socket => this.accept(socket));
  port = 0;
  /** The status /pair-pin-start answers with. */
  pinStartStatus = 200;
  /** The status a transient /pair-setup answers with, as a HomePod's speaker access may refuse. */
  transientStatus = 200;
  /** Each pairing request's path and its X-Apple-HKP header. */
  readonly pairingRequests: { path: string; hkp?: string }[] = [];
  /**
   * The box's own volume, from 0 to 1, as a HomePod has one: its DeviceInfo then names its
   * output, and it answers for that output's level and takes a new one. Undefined, as an Apple TV
   * playing through a TV over HDMI, it says it takes no level.
   */
  volume?: number;
  /** The output its DeviceInfo names, where it has a volume. */
  readonly outputId = 'output-1';
  /**
   * The AirPlay session it plays in with others, as a HomePod an iPhone plays to: its DeviceInfo
   * then names its output and the session, and a request to leave it, naming its output in the
   * cluster-aware field, ends it. Anything else it turns down, as a HomePod does, with error 25.
   */
  airplayGroup?: string;
  /** Ports the box names in SETUP, where a test wants others than its own. */
  eventPort?: number;
  dataPort?: number;
  /** Every MRP message a client sent. */
  readonly received: ProtocolMessage[] = [];
  /** Answers by request type. */
  readonly handlers = new Map<number, MrpHandler>();
  /** What the box says plays, as the SetState it answers a queue request with; undefined answers error 35. */
  nowPlaying?: ProtocolMessage['.setStateMessage'];
  /** Resolve when the fake receives a complete event reply. */
  private resolveEventAnswer!: (reply: ParsedHTTP) => void;
  readonly firstEventAnswer = new Promise<ParsedHTTP>(resolve => { this.resolveEventAnswer = resolve; });
  readonly dataReplies: bigint[] = [];
  readonly socketGroups: Record<AirPlaySocket, Set<Socket>> = { control: new Set(), event: new Set(), data: new Set() };
  readonly controlRequests: string[] = [];
  recordStatus = 200;
  feedbackStatus = 200;
  staleRecordReply = false;
  private dataSockets = new Set<{ socket: Socket; session: HAPSession }>();
  private servers: Server[] = [];

  constructor(hap = new FakeHap()) {
    this.hap = hap;
    this.handlers.set(MessageType.DeviceInfo, () => [{
      type: MessageType.DeviceInfo,
      '.deviceInfoMessage': {
        uniqueIdentifier: 'box', name: 'Box', logicalDeviceCount: 1,
        ...(this.volume === undefined && this.airplayGroup === undefined ? {} : { deviceUID: this.outputId }),
        ...(this.airplayGroup === undefined ? {} : { groupUID: this.airplayGroup, isGroupLeader: false, isAirplayActive: true }),
      },
    }]);
    this.handlers.set(MessageType.ModifyOutputContextRequest, request => {
      const leaving = request['.modifyOutputContextRequestMessage']?.clusterAwareRemovingDevices ?? [];
      if (this.airplayGroup === undefined || !leaving.includes(this.outputId)) {
        return [{ errorCode: 25, errorDescription: "The client's application cancelled the operation." }];
      }
      this.airplayGroup = undefined;
      // A HomePod answers with an envelope of type 0 that carries nothing but the request's identifier.
      return [
        { type: 0 },
        // A box sends its DeviceInfo whole in every update.
        {
          type: MessageType.DeviceInfoUpdate, identifier: undefined,
          '.deviceInfoMessage': { uniqueIdentifier: 'box', name: 'Box', logicalDeviceCount: 1, deviceUID: this.outputId, groupUID: 'own', isGroupLeader: true, isAirplayActive: false },
        },
      ];
    });
    this.handlers.set(MessageType.GetVolumeControlCapabilities, () => [{
      type: MessageType.GetVolumeControlCapabilitiesResult,
      '.getVolumeControlCapabilitiesResultMessage': {
        capabilities: this.volume === undefined ? { volumeControlAvailable: true, volumeCapabilities: 1 } : { volumeControlAvailable: true, volumeCapabilities: 2 },
      },
    }]);
    this.handlers.set(MessageType.GetVolume, request => request['.getVolumeMessage']?.outputDeviceUID === this.outputId && this.volume !== undefined
      ? [{ type: MessageType.GetVolumeResult, '.getVolumeResultMessage': { volume: this.volume } }]
      : [{ type: MessageType.GetVolumeResult, '.getVolumeResultMessage': { volume: 0 } }]);
    this.handlers.set(MessageType.SetVolume, request => {
      const asked = request['.setVolumeMessage'];
      if (this.volume === undefined || asked?.outputDeviceUID !== this.outputId || asked.volume === undefined) return [];
      this.volume = asked.volume;
      return [{ type: MessageType.VolumeDidChange, identifier: undefined, '.volumeDidChangeMessage': { volume: asked.volume, outputDeviceUID: this.outputId } }];
    });
    this.handlers.set(MessageType.PlaybackQueueRequest, request => this.nowPlaying
      ? [{ type: MessageType.SetState, '.setStateMessage': this.withArtwork(request) }]
      : [{ errorCode: 35, errorDescription: 'Could not find the specified now playing client' }]);
    this.handlers.set(MessageType.SendCommand, () => [{ type: MessageType.SendCommandResult, '.sendCommandResultMessage': { sendError: 0 } }]);
  }

  /** A picture the box sends where a queue request asks for one. */
  artwork?: Buffer;

  private withArtwork(request: ProtocolMessage): NonNullable<ProtocolMessage['.setStateMessage']> {
    const state = structuredClone(this.nowPlaying!);
    const wants = request['.playbackQueueRequestMessage']?.artworkWidth;
    const item = state.playbackQueue?.contentItems?.[0];
    if (wants && item && this.artwork) item.artworkData = this.artwork;
    return state;
  }

  async start(): Promise<this> {
    this.port = await listenInBoxRange(this.server);
    return this;
  }

  /** Send MRP messages to every client, in one frame. */
  push(...messages: ProtocolMessage[]): void {
    const frame = buildDataStreamFrame(...messages.map(each => MRPMessage.encode(each)));
    for (const { socket, session } of this.dataSockets) socket.write(session.encrypt(frame));
  }

  sync(sequence: bigint): void {
    const frame = buildDataStreamFrame();
    frame.writeBigUInt64BE(sequence, 20);
    for (const { socket, session } of this.dataSockets) socket.write(session.encrypt(frame));
  }

  /** Drop the sockets for one channel. */
  drop(channel: AirPlaySocket): void {
    for (const socket of this.socketGroups[channel]) socket.destroy();
  }

  private track(socket: Socket, channel: AirPlaySocket): void {
    const sockets = this.socketGroups[channel];
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  }

  private accept(socket: Socket): void {
    this.track(socket, 'control');
    let buffer: Buffer = Buffer.alloc(0);
    let plain: Buffer = Buffer.alloc(0) as Buffer;
    let setup: ((body: Buffer) => Promise<Buffer>) | undefined;
    let transient: ReturnType<FakeHap['transient']> | undefined;
    let verifying: ReturnType<FakeHap['verify']> | undefined;
    let secret: Buffer | undefined;
    const encryptWith = async (key: Buffer): Promise<void> => {
      secret = key;
      const output = await hkdfSha512(key, 'Control-Salt', 'Control-Read-Encryption-Key', 32);
      const input = await hkdfSha512(key, 'Control-Salt', 'Control-Write-Encryption-Key', 32);
      control = new HAPSession(output, input);
    };
    let control: HAPSession | undefined;
    let queue: Promise<unknown> = Promise.resolve();
    socket.on('error', () => {});
    socket.on('data', (data: Buffer) => {
      buffer = Buffer.concat([buffer, data]);
      queue = queue.then(async () => {
        if (control) {
          const { plaintext, rest } = control.decryptAvailable(buffer);
          buffer = rest;
          plain = Buffer.concat([plain, plaintext]);
        } else {
          plain = Buffer.concat([plain, buffer]);
          buffer = Buffer.alloc(0);
        }
        for (;;) {
          const request = parseHTTPMessage(plain, 1024 * 1024);
          if (!request) return;
          plain = plain.subarray(request.totalSize);
          const [method, path] = request.startLine.split(' ');
          if (control) this.controlRequests.push(method);
          const answer = (status: number, body: Buffer = Buffer.alloc(0), cseq = request.headers.cseq): void => {
            const protocol = control ? 'RTSP/1.0' : 'HTTP/1.1';
            const head = `${protocol} ${status} ${status === 200 ? 'OK' : 'Error'}\r\nContent-Length: ${body.length}\r\n${cseq ? `CSeq: ${cseq}\r\n` : ''}\r\n`;
            const bytes = Buffer.concat([Buffer.from(head), body]);
            socket.write(control ? control.encrypt(bytes) : bytes);
          };
          if (!control && path?.startsWith('/pair-')) this.pairingRequests.push({ path, hkp: request.headers['x-apple-hkp'] });
          if (!control && path === '/pair-pin-start') { setup = this.hap.setup(); answer(this.pinStartStatus); continue; }
          if (!control && path === '/pair-setup') {
            const tlv = tlvDecode(request.body);
            // HAP's M1 with the transient flag starts a pairing that leaves no keys.
            if (tlv[TlvTag.SeqNo]?.[0] === 1 && tlv[TlvTag.Flags]?.[0] === 0x10) transient = this.hap.transient();
            if (transient) {
              if (this.transientStatus !== 200) { answer(this.transientStatus); continue; }
              answer(200, transient.step(request.body));
              if (transient.secret) await encryptWith(transient.secret);
              continue;
            }
            answer(200, await (setup ??= this.hap.setup())(request.body));
            continue;
          }
          if (!control && path === '/pair-verify') {
            const tlv = tlvDecode(request.body);
            if (tlv[TlvTag.SeqNo]?.[0] === 1) verifying = this.hap.verify();
            answer(200, await verifying!.step(request.body));
            if (verifying!.secret) await encryptWith(verifying!.secret);
            continue;
          }
          if (control && method === 'SETUP') {
            const body = (parseBuffer(request.body) as Record<string, unknown>[])[0]!;
            const streams = body.streams as { seed: number }[] | undefined;
            if (streams) {
              const port = await this.openData(secret!, streams[0]!.seed);
              answer(200, bplistCreator({ streams: [{ type: 130, dataPort: this.dataPort ?? port }] }));
            } else {
              const port = await this.openEvents(secret!);
              answer(200, bplistCreator({ eventPort: this.eventPort ?? port }));
            }
            continue;
          }
          if (control && method === 'RECORD') {
            if (this.staleRecordReply) answer(200, Buffer.alloc(0), String(Number(request.headers.cseq) - 1));
            answer(this.recordStatus);
            continue;
          }
          if (control) { answer(path === '/feedback' ? this.feedbackStatus : 200); continue; }
          answer(404);
        }
      }).catch(() => socket.destroy());
    });
  }

  private async openEvents(secret: Buffer): Promise<number> {
    const output = await hkdfSha512(secret, 'Events-Salt', 'Events-Write-Encryption-Key', 32);
    const input = await hkdfSha512(secret, 'Events-Salt', 'Events-Read-Encryption-Key', 32);
    const server = createServer(socket => {
      this.track(socket, 'event');
      const session = new HAPSession(output, input);
      let buffer: Buffer = Buffer.alloc(0);
      let plain: Buffer = Buffer.alloc(0);
      socket.on('error', () => {});
      socket.on('data', (data: Buffer) => {
        buffer = Buffer.concat([buffer, data]);
        const { plaintext, rest } = session.decryptAvailable(buffer);
        buffer = rest;
        plain = Buffer.concat([plain, plaintext]);
        const reply = parseHTTPMessage(plain, 0);
        if (reply) {
          plain = plain.subarray(reply.totalSize);
          this.resolveEventAnswer(reply);
        }
      });
      // The box asks something on the event channel; the client answers 200 OK.
      socket.write(session.encrypt(Buffer.from('POST /command RTSP/1.0\r\nCSeq: 7\r\nServer: AirTunes/900.1\r\nContent-Length: 0\r\n\r\n')));
    });
    this.servers.push(server);
    return listenInBoxRange(server);
  }

  private async openData(secret: Buffer, seed: number): Promise<number> {
    const salt = `DataStream-Salt${seed}`;
    const output = await hkdfSha512(secret, salt, 'DataStream-Input-Encryption-Key', 32);
    const input = await hkdfSha512(secret, salt, 'DataStream-Output-Encryption-Key', 32);
    const server = createServer(socket => {
      this.track(socket, 'data');
      const session = new HAPSession(output, input);
      const entry = { socket, session };
      this.dataSockets.add(entry);
      let buffer: Buffer = Buffer.alloc(0);
      let plain: Buffer = Buffer.alloc(0) as Buffer;
      socket.on('error', () => {});
      socket.on('close', () => this.dataSockets.delete(entry));
      socket.on('data', (data: Buffer) => {
        buffer = Buffer.concat([buffer, data]);
        const { plaintext, rest } = session.decryptAvailable(buffer);
        buffer = rest;
        plain = Buffer.concat([plain, plaintext]);
        for (;;) {
          const frame = parseDataStreamFrame(plain, 0);
          if (!frame) return;
          plain = plain.subarray(frame.totalSize);
          if (frame.messageType === 'rply') this.dataReplies.push(frame.seqno);
          for (const bytes of frame.protobufMessages) {
            const message = MRPMessage.decode(bytes);
            this.received.push(message);
            const replies = this.handlers.get(message.type!)?.(message) ?? [];
            if (!replies.length) continue;
            const encoded = replies.map(reply => MRPMessage.encode({ identifier: message.identifier, ...reply }));
            socket.write(session.encrypt(buildDataStreamFrame(...encoded)));
          }
        }
      });
    });
    this.servers.push(server);
    return listenInBoxRange(server);
  }

  async stop(): Promise<void> {
    this.drop('control');
    this.drop('event');
    this.drop('data');
    for (const server of [this.server, ...this.servers]) {
      server.close();
      // Connections still open would hold the server; the tests end them.
    }
  }
}
