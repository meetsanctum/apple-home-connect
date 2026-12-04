/**
 * MRP (Media Remote Protocol) messages: the ProtocolMessages the library sends, and decoding
 * what the box sends, with the schema precompiled into ./schema.ts.
 */

import protobuf from 'protobufjs';
import { randomUUID } from 'node:crypto';
import { MRP_SCHEMA } from './schema.js';
import type { ProtocolMessage } from './types.js';

/**
 * ProtocolMessage.type discriminators, not extension IDs. Decoding keeps any number, so a value
 * missing here still reaches listeners; list it in the ProtocolMessage Type enum too, for reference.
 */
export enum MessageType {
  SendCommand = 1,
  SendCommandResult = 2,
  GetState = 3,
  SetState = 4,
  SetArtwork = 5,
  RegisterHIDDevice = 6,
  RegisterHIDDeviceResult = 7,
  SendHIDEvent = 8,
  SendVirtualTouchEvent = 10,
  Notification = 11,
  ContentItemsChangedNotification = 12,
  DeviceInfo = 15,
  ClientUpdatesConfig = 16,
  VolumeControlAvailability = 17,
  GameController = 18,
  RegisterGameController = 19,
  RegisterGameControllerResponse = 20,
  UnregisterGameController = 21,
  RegisterForGameControllerEvents = 22,
  Keyboard = 23,
  GetKeyboardSession = 24,
  TextInput = 25,
  GetVoiceInputDevices = 26,
  GetVoiceInputDevicesResponse = 27,
  RegisterVoiceInputDevice = 28,
  RegisterVoiceInputDeviceResponse = 29,
  SetRecordingState = 30,
  SendVoiceInput = 31,
  PlaybackQueueRequest = 32,
  Transaction = 33,
  CryptoPairing = 34,
  GameControllerProperties = 35,
  SetReadyState = 36,
  DeviceInfoUpdate = 37,
  SetConnectionState = 38,
  SendButtonEvent = 39,
  SetHiliteMode = 40,
  WakeDevice = 41,
  GenericMessage = 42,
  SetNowPlayingClient = 46,
  SetNowPlayingPlayer = 47,
  ModifyOutputContextRequest = 48,
  GetVolume = 49,
  GetVolumeResult = 50,
  SetVolume = 51,
  VolumeDidChange = 52,
  RemoveClient = 53,
  RemovePlayer = 54,
  UpdateClient = 55,
  UpdateContentItem = 56,
  GetVolumeControlCapabilities = 62,
  GetVolumeControlCapabilitiesResult = 63,
  VolumeControlCapabilitiesDidChange = 64,
  UpdateOutputDevice = 65,
  RemoveOutputDevices = 66,
  SetDefaultSupportedCommands = 72,
  PlayerClientProperties = 104,
  OriginClientProperties = 105,
}

/** Player-state extension fields, by the message type that carries each. */
export const PLAYER_STATE_FIELDS = {
  [MessageType.SetState]: '.setStateMessage',
  [MessageType.UpdateContentItem]: '.updateContentItemMessage',
  [MessageType.SetNowPlayingClient]: '.setNowPlayingClientMessage',
  [MessageType.SetNowPlayingPlayer]: '.setNowPlayingPlayerMessage',
  [MessageType.UpdateClient]: '.updateClientMessage',
  [MessageType.RemoveClient]: '.removeClientMessage',
  [MessageType.RemovePlayer]: '.removePlayerMessage',
  [MessageType.SetDefaultSupportedCommands]: '.setDefaultSupportedCommandsMessage',
} as const satisfies Partial<Record<MessageType, keyof ProtocolMessage>>;

/** The envelope error a box answers with where no app is playing. */
export const MRP_ERROR_NO_NOW_PLAYING_CLIENT = 35;

/** SetConnectionState's states; the box sends Disconnected as it goes to sleep. */
export enum ConnectionState {
  None = 0,
  Connecting = 1,
  Connected = 2,
  Disconnected = 3,
}

// The schema is compiled from src/proto by `pnpm gen:proto`, so no .proto file is read at run
// time. To use another message, add its file to PROTO_FILES in scripts/gen-proto.mjs.
let root: protobuf.Root | null = null;
const types = new Map<string, protobuf.Type>();
let incomingProtocolMessage: protobuf.Type | undefined;

function lookupType(name: string): protobuf.Type {
  let type = types.get(name);
  if (!type) {
    root ??= protobuf.Root.fromJSON(MRP_SCHEMA as protobuf.INamespace);
    type = root.lookupType(name);
    types.set(name, type);
  }
  return type;
}

function lookupIncomingProtocolMessage(): protobuf.Type {
  if (!incomingProtocolMessage) {
    const schema = MRP_SCHEMA as protobuf.INamespace;
    const nested = { ...schema.nested };
    // Treat the outbound routing extension as an unknown field so the reader skips its payload.
    delete nested.modifyOutputContextRequestMessage;
    incomingProtocolMessage = protobuf.Root.fromJSON({ ...schema, nested }).lookupType('ProtocolMessage');
  }
  return incomingProtocolMessage;
}

/** What this client tells the box about itself in DeviceInfo, as the TV Remote app does. */
export interface DeviceInfoOptions {
  uniqueIdentifier: string;
  name: string;
}

/** A ProtocolMessage of `type` with a fresh identifier and an optional extension. */
function encodeMessage(type: MessageType, extension?: { key: keyof ProtocolMessage; typeName: string; fields: Record<string, unknown> }): Buffer {
  const message = lookupType('ProtocolMessage');
  const fields: Record<string, unknown> = { type, identifier: randomUUID().toUpperCase() };
  if (extension) fields[extension.key] = lookupType(extension.typeName).create(extension.fields);
  return Buffer.from(message.encode(message.create(fields)).finish());
}

/** ModifyOutputContextRequest's type for the outputs that share one stream. */
const SHARED_AUDIO_PRESENTATION = 1;

/** Builders of encoded ProtocolMessages, and decoding. */
export const MRPMessage = {
  /** DeviceInfo: the first message on a connection, describing this client. */
  deviceInfo(options: DeviceInfoOptions): Buffer {
    return encodeMessage(MessageType.DeviceInfo, {
      key: '.deviceInfoMessage',
      typeName: 'DeviceInfoMessage',
      fields: {
        uniqueIdentifier: options.uniqueIdentifier,
        name: options.name,
        localizedModelName: 'iPhone',
        systemBuildVersion: '17B111',
        applicationBundleIdentifier: 'com.apple.TVRemote',
        applicationBundleVersion: '344.28',
        protocolVersion: 1,
        lastSupportedMessageType: 108,
        supportsSystemPairing: true,
        allowsPairing: true,
        systemMediaApplication: 'com.apple.TVMusic',
        supportsACL: true,
        supportsSharedQueue: true,
        sharedQueueVersion: 2,
        supportsExtendedMotion: true,
      },
    });
  },

  /** A ProtocolMessage of `type` with no extension. */
  bare(type: MessageType): Buffer {
    return encodeMessage(type);
  },

  setConnectionState(state: ConnectionState): Buffer {
    return encodeMessage(MessageType.SetConnectionState, {
      key: '.setConnectionStateMessage', typeName: 'SetConnectionStateMessage', fields: { state },
    });
  },

  /** Which updates the box should push. */
  clientUpdatesConfig(options: { artworkUpdates?: boolean; nowPlayingUpdates?: boolean; volumeUpdates?: boolean; keyboardUpdates?: boolean }): Buffer {
    return encodeMessage(MessageType.ClientUpdatesConfig, {
      key: '.clientUpdatesConfigMessage', typeName: 'ClientUpdatesConfigMessage', fields: options,
    });
  },

  /** A playback command, with options such as `playbackPosition`. */
  sendCommand(command: number, options?: Record<string, unknown>): Buffer {
    const fields: Record<string, unknown> = { command };
    if (options) fields.options = lookupType('CommandOptions').create(options);
    return encodeMessage(MessageType.SendCommand, { key: '.sendCommandMessage', typeName: 'SendCommandMessage', fields });
  },

  /** Ask for the playing item, with its picture at the size given; the reply is a SetState. */
  playbackQueueRequest(options: { artworkWidth?: number; artworkHeight?: number } = {}): Buffer {
    return encodeMessage(MessageType.PlaybackQueueRequest, {
      key: '.playbackQueueRequestMessage',
      typeName: 'PlaybackQueueRequestMessage',
      fields: {
        location: 0,
        length: 1,
        includeMetadata: true,
        artworkWidth: options.artworkWidth ?? 0,
        artworkHeight: options.artworkHeight ?? 0,
        includeLyrics: false,
        includeInfo: false,
        includeLanguageOptions: false,
      },
    });
  },

  /** Ask for an output's volume, from 0 to 1; the reply is a GetVolumeResult. */
  getVolume(outputDeviceUID: string): Buffer {
    return encodeMessage(MessageType.GetVolume, {
      key: '.getVolumeMessage', typeName: 'GetVolumeMessage', fields: { outputDeviceUID },
    });
  },

  /** Set an output's volume, from 0 to 1; the box says so with a VolumeDidChange. */
  setVolume(outputDeviceUID: string, volume: number): Buffer {
    return encodeMessage(MessageType.SetVolume, {
      key: '.setVolumeMessage', typeName: 'SetVolumeMessage', fields: { outputDeviceUID, volume },
    });
  },

  /**
   * Take an output out of the AirPlay session it plays in, as the sender's own speaker picker
   * does; the box answers with an empty reply or an error.
   */
  leaveOutputContext(outputDeviceUID: string): Buffer {
    return encodeMessage(MessageType.ModifyOutputContextRequest, {
      key: '.modifyOutputContextRequestMessage',
      typeName: 'ModifyOutputContextRequestMessage',
      fields: { type: SHARED_AUDIO_PRESENTATION, clusterAwareRemovingDevices: [outputDeviceUID] },
    });
  },

  /**
   * A ProtocolMessage as a plain object, extensions under '.fooMessage' keys. Only fields on the
   * wire are set, so `'field' in message` means the box sent it. Enums stay numbers, 64-bit
   * integers decimal strings, and bytes Buffers. Incoming messages skip the outbound routing extension.
   */
  decode(data: Uint8Array, direction: 'in' | 'out' = 'out'): ProtocolMessage {
    const message = direction === 'in' ? lookupIncomingProtocolMessage() : lookupType('ProtocolMessage');
    return message.toObject(message.decode(data), { longs: String }) as ProtocolMessage;
  },

  /** A decoded message encoded again, as a replayed recording needs. */
  encode(decoded: ProtocolMessage): Buffer {
    const message = lookupType('ProtocolMessage');
    return Buffer.from(message.encode(message.fromObject(decoded as Record<string, unknown>)).finish());
  },
};
