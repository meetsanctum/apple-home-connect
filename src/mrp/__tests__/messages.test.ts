/** MRP builders and decoding, against wire bytes written out by hand. */
import { describe, it, expect } from 'vitest';
import { MRPMessage, MessageType, ConnectionState } from '../messages.js';

describe('MRP messages', () => {
  it('gives every request a fresh upper-case identifier', () => {
    const a = MRPMessage.decode(MRPMessage.bare(MessageType.GetKeyboardSession));
    const b = MRPMessage.decode(MRPMessage.bare(MessageType.GetKeyboardSession));
    expect(a.identifier).toMatch(/^[0-9A-F-]{36}$/);
    expect(a.identifier).not.toBe(b.identifier);
  });

  it('describes this client in DeviceInfo as the TV Remote app does', () => {
    const decoded = MRPMessage.decode(MRPMessage.deviceInfo({ uniqueIdentifier: 'client-1', name: 'Test' }));
    expect(decoded.type).toBe(MessageType.DeviceInfo);
    expect(decoded['.deviceInfoMessage']).toMatchObject({
      uniqueIdentifier: 'client-1', name: 'Test', applicationBundleIdentifier: 'com.apple.TVRemote', protocolVersion: 1,
    });
  });

  it('keeps a type the schema doesn\'t list instead of dropping the message', () => {
    // Type 120, then field 85, uniqueIdentifier, "abc".
    const decoded = MRPMessage.decode(Buffer.from('0878aa0503616263', 'hex'));
    expect(decoded.type).toBe(120);
    expect(decoded.uniqueIdentifier).toBe('abc');
  });

  it('decodes only the fields on the wire, with no defaults', () => {
    // Type 4 with an empty SetStateMessage extension (field 9).
    expect(MRPMessage.decode(Buffer.from('08044a00', 'hex'))['.setStateMessage']).toEqual({});
    const info = MRPMessage.decode(MRPMessage.deviceInfo({ uniqueIdentifier: 'u', name: 'n' }))['.deviceInfoMessage']!;
    expect(Object.hasOwn(info, 'logicalDeviceCount')).toBe(false);
  });

  it('reads SetConnectionState as the box sends it on going to sleep', () => {
    const sent = MRPMessage.decode(MRPMessage.setConnectionState(ConnectionState.Disconnected));
    expect(sent.type).toBe(MessageType.SetConnectionState);
    expect(sent['.setConnectionStateMessage']).toEqual({ state: 3 });
  });

  it('puts a seek\'s position in the command\'s options', () => {
    const decoded = MRPMessage.decode(MRPMessage.sendCommand(45, { playbackPosition: 61.5 }));
    expect(decoded.type).toBe(MessageType.SendCommand);
    expect(decoded['.sendCommandMessage']).toEqual({ command: 45, options: { playbackPosition: 61.5 } });
  });

  it('encodes SetVolume with the expected wire fields', () => {
    const message = MRPMessage.setVolume('speaker', 0.25);
    const { identifier } = MRPMessage.decode(message);
    expect(message).toEqual(Buffer.concat([
      Buffer.from('08331224', 'hex'), // Type 51, followed by a 36-byte identifier in field 2.
      Buffer.from(identifier!, 'ascii'),
      // Extension 55: float 0.25 in field 1 and "speaker" in field 2.
      Buffer.from('ba030e0d0000803e1207737065616b6572', 'hex'),
    ]));
  });

  it('encodes a leave request with the expected wire fields', () => {
    const message = MRPMessage.leaveOutputContext('speaker');
    const { identifier } = MRPMessage.decode(message);
    expect(message).toEqual(Buffer.concat([
      Buffer.from('08301224', 'hex'), // Type 48, followed by a 36-byte identifier in field 2.
      Buffer.from(identifier!, 'ascii'),
      // Extension 52: context type 1 in field 1 and the output to remove in field 6.
      Buffer.from('a2030b08013207737065616b6572', 'hex'),
    ]));
  });

  it('asks for the playing item, with its picture only when a size is given', () => {
    const plain = MRPMessage.decode(MRPMessage.playbackQueueRequest())['.playbackQueueRequestMessage'];
    expect(plain).toMatchObject({ location: 0, length: 1, includeMetadata: true, artworkWidth: 0, artworkHeight: 0 });
    const sized = MRPMessage.decode(MRPMessage.playbackQueueRequest({ artworkWidth: 600, artworkHeight: 600 }))['.playbackQueueRequestMessage'];
    expect(sized).toMatchObject({ artworkWidth: 600, artworkHeight: 600 });
  });

  it('encodes a decoded message back to the same bytes', () => {
    const original = MRPMessage.sendCommand(45, { playbackPosition: 12 });
    expect(MRPMessage.encode(MRPMessage.decode(original)).equals(original)).toBe(true);
  });
});
