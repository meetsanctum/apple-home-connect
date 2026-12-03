/** HTTP and RTSP messages as AirPlay sends them: on the control socket, and on the event channel. */
import { MAX_HTTP_HEADER } from '../limits.js';
import { ProtocolError } from '../errors.js';

/** One message split off the front of a buffer. */
export interface ParsedHTTP {
  /** The request line or the status line. */
  startLine: string;
  /** Header names in lower case; a repeated header keeps its last value. */
  headers: Record<string, string>;
  body: Buffer;
  /** Bytes it took from the buffer, headers and body. */
  totalSize: number;
}

/**
 * The message at the start of `buf`, or null until all of it has arrived.
 * @throws ProtocolError on headers over 64 KiB, a body over `maxBody`, a bad or repeated
 *   Content-Length, or any Transfer-Encoding
 */
export function parseHTTPMessage(buf: Buffer, maxBody: number): ParsedHTTP | null {
  const headerEnd = buf.indexOf('\r\n\r\n');
  if (headerEnd === -1) {
    if (buf.length > MAX_HTTP_HEADER) throw new ProtocolError('HTTP headers over the limit');
    return null;
  }
  if (headerEnd > MAX_HTTP_HEADER) throw new ProtocolError('HTTP headers over the limit');

  const lines = buf.subarray(0, headerEnd).toString('utf-8').split('\r\n');
  const headers: Record<string, string> = {};
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const name = line.substring(0, colon).trim().toLowerCase();
    if (name === 'transfer-encoding') throw new ProtocolError('HTTP Transfer-Encoding is not supported');
    if (name === 'content-length' && Object.hasOwn(headers, name)) throw new ProtocolError('HTTP Content-Length repeated');
    headers[name] = line.substring(colon + 1).trim();
  }

  const bodyStart = headerEnd + 4;
  const length = headers['content-length'] ?? '0';
  if (!/^\d{1,15}$/.test(length)) throw new ProtocolError('HTTP Content-Length is not a length');
  const contentLength = Number(length);
  if (contentLength > maxBody) throw new ProtocolError('HTTP body over the limit');
  const totalSize = bodyStart + contentLength;
  if (buf.length < totalSize) return null;
  return { startLine: lines[0]!, headers, body: Buffer.from(buf.subarray(bodyStart, totalSize)), totalSize };
}

/** The status code of a response's status line, or undefined where it isn't one. */
export function statusOf(startLine: string): number | undefined {
  const match = /^(?:RTSP|HTTP)\/\d\.\d (\d{3})\b/.exec(startLine);
  return match ? Number(match[1]) : undefined;
}
