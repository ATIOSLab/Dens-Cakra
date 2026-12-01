import { Agent as HttpsAgent } from 'node:https';
import * as net from 'node:net';
import * as tls from 'node:tls';

export interface SocksProxyConfig {
  host: string;
  port: number;
  username?: string;
  password?: string;
  remoteResolve: boolean;
}

/** Parse `socks5://user:pass@host:port` or `socks5h://host:port`; null when unset. */
export function parseSocksProxy(raw: string | undefined | null): SocksProxyConfig | null {
  const value = (raw ?? '').trim();
  if (!value) {
    return null;
  }
  const match = /^socks5(h)?:\/\/(?:([^:@/]+)(?::([^@/]+))?@)?([^:/]+):(\d+)\/?$/i.exec(value);
  if (!match) {
    throw new Error(`Invalid WHATSAPP_SOCKS_PROXY value: ${value}`);
  }
  return {
    remoteResolve: Boolean(match[1]),
    username: match[2] ? decodeURIComponent(match[2]) : undefined,
    password: match[3] ? decodeURIComponent(match[3]) : undefined,
    host: match[4],
    port: Number(match[5]),
  };
}

const SOCKS_TIMEOUT_MS = 20_000;

/** Minimal SOCKS5 (RFC 1928) CONNECT client — no external dependency. */
export function socks5Connect(
  proxy: SocksProxyConfig,
  targetHost: string,
  targetPort: number,
): Promise<net.Socket> {
  return new Promise<net.Socket>((resolve, reject) => {
    const socket = net.connect({ host: proxy.host, port: proxy.port });
    let buffer = Buffer.alloc(0);
    let stage: 'greeting' | 'auth' | 'connect' | 'done' = 'greeting';
    let settled = false;

    const timer = setTimeout(() => fail(new Error('SOCKS5 handshake timeout')), SOCKS_TIMEOUT_MS);

    const cleanup = () => {
      clearTimeout(timer);
      socket.removeListener('error', onError);
      socket.removeListener('data', onData);
    };

    const fail = (error: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      socket.destroy();
      reject(error);
    };

    const succeed = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      socket.setNoDelay(true);
      resolve(socket);
    };

    const onError = (error: Error) => fail(error);

    const sendGreeting = () => {
      stage = 'greeting';
      const methods = proxy.username ? [0x05, 0x01, 0x02] : [0x05, 0x01, 0x00];
      socket.write(Buffer.from(methods));
    };

    const sendAuth = () => {
      stage = 'auth';
      const user = Buffer.from(proxy.username ?? '', 'utf8');
      const pass = Buffer.from(proxy.password ?? '', 'utf8');
      socket.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]));
    };

    const sendConnect = () => {
      stage = 'connect';
      const header = Buffer.from([0x05, 0x01, 0x00]);
      const portBytes = Buffer.from([(targetPort >> 8) & 0xff, targetPort & 0xff]);
      if (net.isIPv4(targetHost)) {
        const parts = targetHost.split('.').map((part) => Number(part));
        socket.write(Buffer.concat([header, Buffer.from([0x01, ...parts]), portBytes]));
        return;
      }
      if (net.isIPv6(targetHost)) {
        const addr = Buffer.alloc(16);
        const expanded = targetHost.includes('::')
          ? expandIpv6(targetHost)
          : targetHost.replace(/:/g, '');
        for (let i = 0; i < 8; i += 1) {
          addr.writeUInt16BE(parseInt(expanded.slice(i * 4, i * 4 + 4) || '0', 16), i * 2);
        }
        socket.write(Buffer.concat([header, Buffer.from([0x04]), addr, portBytes]));
        return;
      }
      const hostBytes = Buffer.from(targetHost, 'utf8');
      socket.write(
        Buffer.concat([header, Buffer.from([0x03, hostBytes.length]), hostBytes, portBytes]),
      );
    };

    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (stage === 'greeting') {
        if (buffer.length < 2) {
          return;
        }
        if (buffer[0] !== 0x05) {
          fail(new Error('SOCKS5 proxy replied with unexpected version'));
          return;
        }
        const method = buffer[1];
        buffer = buffer.subarray(2);
        if (method === 0x00) {
          sendConnect();
          return;
        }
        if (method === 0x02) {
          sendAuth();
          return;
        }
        fail(new Error(`SOCKS5 proxy refused auth methods (${method})`));
        return;
      }
      if (stage === 'auth') {
        if (buffer.length < 2) {
          return;
        }
        const status = buffer[1];
        buffer = buffer.subarray(2);
        if (status !== 0x00) {
          fail(new Error('SOCKS5 authentication failed'));
          return;
        }
        sendConnect();
        return;
      }
      if (stage === 'connect') {
        if (buffer.length < 5) {
          return;
        }
        const reply = buffer[1];
        if (reply !== 0x00) {
          fail(new Error(`SOCKS5 connect failed with code ${reply}`));
          return;
        }
        const atyp = buffer[3];
        let addrLength = 0;
        if (atyp === 0x01) {
          addrLength = 4;
        } else if (atyp === 0x04) {
          addrLength = 16;
        } else if (atyp === 0x03) {
          if (buffer.length < 5) {
            return;
          }
          addrLength = 1 + buffer[4];
        } else {
          fail(new Error('SOCKS5 proxy returned unknown address type'));
          return;
        }
        const total = 4 + addrLength + 2;
        if (buffer.length < total) {
          return;
        }
        const rest = buffer.subarray(total);
        buffer = Buffer.alloc(0);
        if (rest.length > 0) {
          socket.unshift(rest);
        }
        stage = 'done';
        succeed();
      }
    };

    socket.on('error', onError);
    socket.on('data', onData);
    socket.once('connect', sendGreeting);
  });
}

function expandIpv6(address: string): string {
  const [head, tail] = address.split('::');
  const headParts = head ? head.split(':') : [];
  const tailParts = tail ? tail.split(':') : [];
  const missing = 8 - headParts.length - tailParts.length;
  const groups = [...headParts, ...Array.from({ length: Math.max(missing, 0) }, () => '0'), ...tailParts];
  return groups.map((group) => group.padStart(4, '0')).join('');
}

/**
 * HTTPS agent that dials every WhatsApp WebSocket through a SOCKS5 proxy and wraps it in TLS.
 * Baileys needs a real https.Agent; a raw SOCKS socket fails with `Parse Error`.
 */
export class SocksWhatsAppAgent extends HttpsAgent {
  constructor(
    private readonly proxy: SocksProxyConfig,
    options: { maxSockets?: number } = {},
  ) {
    super({ keepAlive: true, maxSockets: options.maxSockets ?? 20 });
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  override createConnection(options: any, callback: any) {
    const host = String(options?.host ?? options?.hostname ?? '');
    const port = Number(options?.port ?? 443);
    const rejectUnauthorized = options?.rejectUnauthorized !== false;
    void socks5Connect(this.proxy, host, port)
      .then((raw) => {
        raw.setKeepAlive(true, 30_000);
        const secure = tls.connect({
          socket: raw,
          servername: net.isIP(host) ? undefined : host,
          ALPNProtocols: ['http/1.1'],
          rejectUnauthorized,
        });
        secure.once('secureConnect', () => callback(null, secure));
        secure.once('error', (error: Error) => {
          raw.destroy();
          callback(error, undefined);
        });
      })
      .catch((error: Error) => callback(error, undefined));
    return undefined;
  }
}

let cachedAgent: SocksWhatsAppAgent | null = null;
let cachedKey = '';

/** Returns a process-wide agent for the given proxy URL, or null when no proxy is configured. */
export function getWhatsAppSocksAgent(raw: string | undefined | null): SocksWhatsAppAgent | null {
  const proxy = parseSocksProxy(raw);
  if (!proxy) {
    return null;
  }
  const key = `${proxy.host}:${proxy.port}:${proxy.username ?? ''}`;
  if (!cachedAgent || cachedKey !== key) {
    cachedAgent = new SocksWhatsAppAgent(proxy);
    cachedKey = key;
  }
  return cachedAgent;
}