import { expect, it } from 'vitest';
import { AirPlaySession } from '../session.js';
import { ProtocolError } from '../../errors.js';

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
