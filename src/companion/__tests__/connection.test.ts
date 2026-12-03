import { expect, it, vi } from 'vitest';
import { CompanionConnection } from '../connection.js';
import { CompanionSession } from '../companion-session.js';
import { FrameType } from '../framing.js';
import { opackDecode, opackEncode, type OpackDict, type OpackValue } from '../opack.js';
import { Unreachable } from '../../errors.js';

it('keeps a timed-out request ID reserved through wraparound until its late reply arrives', async () => {
  vi.useFakeTimers();
  const key = Buffer.alloc(32);
  const connection = new CompanionConnection('offline', 1, {
    clientId: 'client', serverId: 'box', clientLTSK: key, clientLTPK: key, serverLTPK: key,
  });
  const transport = connection as unknown as {
    session: CompanionSession;
    socket: { write(data: Buffer): void; destroy(): void };
    onData(data: Buffer): void;
  };
  const peer = new CompanionSession(key, key);
  transport.session = new CompanionSession(key, key);
  let lastId: OpackValue | undefined;
  transport.socket = {
    write(data) {
      const request = opackDecode(peer.decrypt(data.subarray(0, 4), data.subarray(4))) as OpackDict;
      lastId = request.get('_x');
    },
    destroy() {},
  };
  const deliver = (id: OpackValue, label: string) => {
    const reply = new Map<OpackValue, OpackValue>([['_x', id], ['_t', 3], ['label', label]]);
    transport.onData(peer.encrypt(FrameType.E_OPACK, opackEncode(reply)));
  };

  try {
    const timeout = expect(connection.sendRequest('request', new Map(), 10)).rejects.toThrow(Unreachable);
    const reservedId = lastId!;
    await vi.advanceTimersByTimeAsync(10);
    await timeout;

    for (let id = 2; id <= 127; id++) {
      const request = connection.sendRequest('request', new Map());
      expect(lastId).toBe(id);
      deliver(id, 'current');
      await request;
    }
    const wrapped = connection.sendRequest('request', new Map());
    expect(lastId).toBe(2);
    deliver(reservedId, 'late');
    deliver(lastId!, 'current');
    expect((await wrapped).get('label')).toBe('current');

    for (let id = 3; id <= 127; id++) {
      const request = connection.sendRequest('request', new Map());
      deliver(lastId!, 'current');
      await request;
    }
    const reused = connection.sendRequest('request', new Map());
    expect(lastId).toBe(reservedId);
    deliver(lastId!, 'current');
    await reused;
  } finally {
    connection.close();
    vi.useRealTimers();
  }
});
