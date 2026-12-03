import { Socket } from 'node:net';
import bplistCreator from 'bplist-creator';
import { expect, it, vi } from 'vitest';
import { AirPlaySession } from '../session.js';
import { ProtocolError } from '../../errors.js';
import * as net from '../../net.js';
import type { ParsedHTTP } from '../http-message.js';

it('rejects trailing plaintext on the control connection during pair verification', async () => {
  const key = Buffer.alloc(32);
  const session = new AirPlaySession('offline', 7000, {
    clientId: 'client', serverId: 'box', clientLTSK: key, clientLTPK: key, serverLTPK: key,
  }, { name: 'Test' });
  const control = session as unknown as {
    socket: { write(data: Buffer): void; destroy(): void };
    post(path: string, body: Buffer): Promise<Buffer>;
    onData(data: Buffer): void;
  };
  control.socket = {
    write() {
      control.onData(Buffer.from('HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\nextra'));
    },
    destroy() {},
  };
  await expect(control.post('/pair-verify', Buffer.alloc(0))).rejects.toThrow(ProtocolError);
});

it.each([
  { remoteAddress: '192.0.2.2', localAddress: '192.0.2.1', peer: '192.0.2.2' },
  { remoteAddress: 'fe80::2%en1', localAddress: 'fe80::1', peer: 'fe80::2%en1' },
  { remoteAddress: 'fe80::2', localAddress: 'fe80::1%en1', peer: 'fe80::2%en1' },
  { remoteAddress: 'fe80::2', localAddress: 'fe80::1', peer: 'fe80::2' },
])('opens both side channels at $peer, the control socket peer', async ({ remoteAddress, localAddress, peer }) => {
  const socket = Object.defineProperties(new Socket(), {
    remoteAddress: { value: remoteAddress },
    localAddress: { value: localAddress },
  });
  const connect = vi.spyOn(net, 'connectSocket')
    .mockResolvedValueOnce(socket)
    .mockImplementation(async () => new Socket());
  const session = new AirPlaySession('speaker.local', 7000, 'transient', { name: 'Test' });
  const control = session as unknown as {
    pairTransient(): Promise<Buffer>;
    request(): Promise<Pick<ParsedHTTP, 'body'>>;
  };
  vi.spyOn(control, 'pairTransient').mockResolvedValue(Buffer.alloc(64));
  vi.spyOn(control, 'request')
    .mockResolvedValueOnce({ body: bplistCreator({ eventPort: 49153 }) })
    .mockResolvedValueOnce({ body: Buffer.alloc(0) })
    .mockResolvedValueOnce({ body: bplistCreator({ streams: [{ type: 130, dataPort: 49154 }] }) });
  try {
    await session.open();
    expect(connect.mock.calls.map(([host, port]) => [host, port])).toEqual([
      ['speaker.local', 7000], [peer, 49153], [peer, 49154],
    ]);
  } finally {
    session.close();
    vi.restoreAllMocks();
  }
});
