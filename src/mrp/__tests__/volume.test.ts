/** A box's volume over MRP, from the messages a HomePod and an Apple TV send. */
import { describe, expect, it } from 'vitest';
import { VolumeState } from '../volume.js';
import { MessageType } from '../messages.js';
import type { ProtocolMessage } from '../types.js';

const deviceInfo = (fields: Record<string, unknown>): ProtocolMessage => ({ type: MessageType.DeviceInfo, '.deviceInfoMessage': fields });
const available = (volumeCapabilities: number, volumeControlAvailable = true): ProtocolMessage =>
  ({ type: MessageType.VolumeControlAvailability, '.volumeControlAvailabilityMessage': { volumeControlAvailable, volumeCapabilities } });
const changed = (volume: number, outputDeviceUID = 'speaker'): ProtocolMessage =>
  ({ type: MessageType.VolumeDidChange, '.volumeDidChangeMessage': { volume, outputDeviceUID } });

/** As a HomePod opens: its DeviceInfo names its speaker, which takes a level. */
function homePod(): VolumeState {
  const volume = new VolumeState();
  volume.update(deviceInfo({ deviceUID: 'speaker' }));
  volume.update(available(2));
  return volume;
}

describe('a box that takes a level', () => {
  it('asks its own output for the level once, and takes the answer as 0 to 100', () => {
    const volume = homePod();
    expect(volume.takesLevel).toBe(true);
    expect(volume.toAsk()).toBe('speaker');
    expect(volume.toAsk()).toBeUndefined();
    expect(volume.answered('speaker', 0.18700000643730164)).toBe(true);
    expect(volume.level).toBe(18.7);
    expect(volume.toAsk()).toBeUndefined();
  });

  it('follows the changes it sends for its own output only', () => {
    const volume = homePod();
    expect(volume.update(changed(0.4))).toBe(true);
    expect(volume.level).toBe(40);
    expect(volume.update(changed(0.9, 'another'))).toBe(false);
    expect(volume.update(changed(0))).toBe(true);
    expect(volume.level).toBe(0);
  });

  it("doesn't take 0 or an out-of-range answer as a level, and asks again only after no answer", () => {
    const volume = homePod();
    volume.toAsk();
    expect(volume.answered('speaker', 0)).toBe(false);
    expect(volume.answered('speaker', 1.5)).toBe(false);
    expect(volume.level).toBeNull();
    expect(volume.toAsk()).toBeUndefined();
    volume.failed('speaker');
    expect(volume.toAsk()).toBe('speaker');
  });

  it('lets a change sent meanwhile win over the answer', () => {
    const volume = homePod();
    volume.toAsk();
    volume.update(changed(0.5));
    expect(volume.answered('speaker', 0.2)).toBe(false);
    expect(volume.level).toBe(50);
  });

  it("names a stereo pair's cluster as its output", () => {
    const volume = new VolumeState();
    volume.update(deviceInfo({ deviceUID: 'speaker', clusterID: 'pair' }));
    volume.update(available(3));
    expect(volume.settable).toBe('pair');
  });

  it('takes capabilities from the answer to its question and from a change for its output', () => {
    const volume = new VolumeState();
    volume.update(deviceInfo({ deviceUID: 'speaker' }));
    volume.update({ type: MessageType.GetVolumeControlCapabilitiesResult, '.getVolumeControlCapabilitiesResultMessage': { capabilities: { volumeControlAvailable: true, volumeCapabilities: 2 } } });
    expect(volume.takesLevel).toBe(true);
    volume.update({ type: MessageType.VolumeControlCapabilitiesDidChange, '.volumeControlCapabilitiesDidChangeMessage': { capabilities: { volumeCapabilities: 1 }, outputDeviceUID: 'another' } });
    expect(volume.takesLevel).toBe(true);
    volume.update({ type: MessageType.VolumeControlCapabilitiesDidChange, '.volumeControlCapabilitiesDidChangeMessage': { capabilities: { volumeCapabilities: 1 }, outputDeviceUID: 'speaker' } });
    expect(volume.takesLevel).toBe(false);
  });

  it('drops its level when its output stops taking one, and asks again when it takes one back', () => {
    const volume = homePod();
    volume.update(changed(0.3));
    expect(volume.update(available(1))).toBe(true);
    expect(volume.level).toBeNull();
    expect(volume.toAsk()).toBeUndefined();
    volume.update(available(2));
    expect(volume.toAsk()).toBe('speaker');
  });

  it('forgets what it knew where a pushed availability says nothing', () => {
    const volume = homePod();
    volume.update({ type: MessageType.VolumeControlAvailability });
    expect(volume.takesLevel).toBe(false);
  });
});

describe('a box that takes no level', () => {
  it("never has one, as an Apple TV playing through a TV over HDMI", () => {
    const volume = new VolumeState();
    volume.update(deviceInfo({ deviceUID: 'tv' }));
    volume.update(available(1));
    expect(volume.toAsk()).toBeUndefined();
    expect(volume.update(changed(0.5, 'tv'))).toBe(false);
    expect(volume.level).toBeNull();
    expect(volume.settable).toBeUndefined();
  });

  it('takes no level before its DeviceInfo names an output', () => {
    const volume = new VolumeState();
    volume.update(available(2));
    expect(volume.takesLevel).toBe(false);
    expect(volume.toAsk()).toBeUndefined();
  });
});
