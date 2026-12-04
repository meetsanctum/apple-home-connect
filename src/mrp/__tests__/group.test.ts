/** The AirPlay session a box plays in, from the DeviceInfo three HomePods sent while an iPhone played to them. */
import { describe, expect, it } from 'vitest';
import { GroupState } from '../group.js';
import { MessageType } from '../messages.js';
import type { ProtocolMessage } from '../types.js';

const info = (fields: Record<string, unknown>, type = MessageType.DeviceInfo): ProtocolMessage => ({ type, '.deviceInfoMessage': fields });
const update = (fields: Record<string, unknown>): ProtocolMessage => info(fields, MessageType.DeviceInfoUpdate);

/** As a HomePod reports itself while an iPhone plays to it and others. */
const inSession = { deviceUID: 'speaker', groupUID: 'session', isGroupLeader: false, isAirplayActive: true };
/** As it reports itself on its own: a group of its own, leading it, with AirPlay inactive. */
const alone = { deviceUID: 'speaker', groupUID: 'own+1', isGroupLeader: true, isAirplayActive: false };

describe('a box in an AirPlay session', () => {
  it("says the session's id, and its own output", () => {
    const group = new GroupState();
    expect(group.update(info(inSession))).toBe(true);
    expect(group.group).toBe('session');
    expect(group.device).toBe('speaker');
  });

  it('says none once it plays on its own again', () => {
    const group = new GroupState();
    group.update(info(inSession));
    expect(group.update(update(alone))).toBe(true);
    expect(group.group).toBeNull();
    expect(group.device).toBe('speaker');
  });

  it('reads an update whole, as a box sends it', () => {
    const group = new GroupState();
    group.update(info(inSession));
    expect(group.update(update({ ...inSession, logicalDeviceCount: 0 }))).toBe(false);
    expect(group.group).toBe('session');
    // An update that leaves the session's fields out says the box is in none.
    expect(group.update(update({ logicalDeviceCount: 1 }))).toBe(true);
    expect(group.group).toBeNull();
    expect(group.device).toBeUndefined();
  });

  it('is not changed by other messages', () => {
    const group = new GroupState();
    group.update(info(inSession));
    expect(group.update({ type: MessageType.SetState, '.setStateMessage': { playbackState: 2 } })).toBe(false);
    expect(group.group).toBe('session');
  });
});

describe('a HomePod leading a session', () => {
  /** As one reported itself while leading another: its own group, leading, AirPlay inactive. */
  const leading = { deviceUID: 'leader', groupUID: 'led', isGroupLeader: true, isAirplayActive: false, groupedDevices: [{ name: 'Office', deviceUID: 'member', groupUID: 'led' }] };

  it("says its session's id, the one the boxes it leads report", () => {
    const leader = new GroupState();
    const member = new GroupState();
    leader.update(info(leading));
    member.update(info({ deviceUID: 'member', groupUID: 'led', isGroupLeader: false, isAirplayActive: true }));
    expect(leader.group).toBe('led');
    expect(member.group).toBe('led');
  });

  it('says none once it leads no one', () => {
    const leader = new GroupState();
    leader.update(info(leading));
    expect(leader.update(update({ ...leading, groupedDevices: [] }))).toBe(true);
    expect(leader.group).toBeNull();
  });
});

describe('a HomePod in a stereo pair', () => {
  it("names the pair's cluster as its output, as its volume does", () => {
    const group = new GroupState();
    group.update(info({ ...inSession, clusterID: 'pair' }));
    expect(group.device).toBe('pair');
    expect(group.group).toBe('session');
  });
});

describe('a box on its own', () => {
  it('says none, though it reports a group of its own', () => {
    const group = new GroupState();
    expect(group.update(info(alone))).toBe(false);
    expect(group.group).toBeNull();
  });

  it('says none where it names no group, as an Apple TV with nothing sent to it', () => {
    const group = new GroupState();
    group.update(info({ deviceUID: 'tv', isAirplayActive: true }));
    expect(group.group).toBeNull();
  });

  it('keeps no id over the limit or empty', () => {
    const group = new GroupState();
    group.update(info({ ...inSession, groupUID: 'x'.repeat(257), deviceUID: '' }));
    expect(group.group).toBeNull();
    expect(group.device).toBeUndefined();
  });
});
