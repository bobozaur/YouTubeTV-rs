import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createSocket } from 'node:dgram';
import { networkInterfaces } from 'node:os';
import type { SSDP } from '@achingbrain/ssdp';

export interface DialOptions {
  uuid: string;
  name: string;
  port?: number;
  interfaceName?: string;
  onLaunch: (parameters: URLSearchParams) => Promise<void>;
  getState: () => 'stopped' | 'running';
  onError: (error: Error) => void;
}

const SERVICE = 'urn:dial-multiscreen-org:service:dial:1';
const DEVICE = 'urn:dial-multiscreen-org:device:dial:1';
const xml = (text: string): string => text.replace(/[<>&"']/g, value => ({
  '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;',
}[value]!));

/** DIAL launch is not a controller connection or a controller departure. */
export class DialServer {
  private server?: Server;
  private ssdp?: SSDP;
  private advertisedAddress?: string;
  private refreshTimer?: NodeJS.Timeout;
  private refreshTask?: Promise<void>;
  private stopTask?: Promise<void>;
  private stopping = false;
  private actualPort = 0;
  private launchTail: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: DialOptions) {}

  get port(): number { return this.actualPort; }

  async start(): Promise<void> {
    this.stopping = false;
    this.server = createServer((request, response) => {
      void this.handle(request, response).catch(error => {
        this.options.onError(asError(error));
        if (!response.headersSent) response.writeHead(503);
        response.end();
      });
    });
    this.server.requestTimeout = 10_000;
    this.server.headersTimeout = 10_000;
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.options.port ?? 0, '0.0.0.0', () => {
        this.server!.off('error', reject);
        resolve();
      });
    });
    this.server.on('error', this.options.onError);
    const bound = this.server.address();
    if (!bound || typeof bound === 'string') throw new Error('DIAL HTTP listener has no TCP port');
    this.actualPort = bound.port;
    // The actual bound port is known before anything advertises it.
    await this.refreshAdvertisement();
    this.refreshTimer = setInterval(() => void this.refreshAdvertisement(), 15_000);
    this.refreshTimer.unref();
  }

  async stop(): Promise<void> {
    return this.stopTask ??= this.close();
  }

  private async close(): Promise<void> {
    this.stopping = true;
    clearInterval(this.refreshTimer);
    // A network refresh can be awaiting SSDP startup when Quit or Settings stops it.
    await this.refreshTask;
    await this.ssdp?.stop();
    this.ssdp = undefined;
    if (this.server) {
      this.server.closeAllConnections();
      await new Promise<void>(resolve => this.server!.close(() => resolve()));
      this.server = undefined;
    }
  }

  private refreshAdvertisement(): Promise<void> {
    if (this.stopping) return Promise.resolve();
    return this.refreshTask ??= this.advertise().finally(() => { this.refreshTask = undefined; });
  }

  private async advertise(): Promise<void> {
    try {
      const address = await localAddress(this.options.interfaceName);
      if (this.stopping || (address === this.advertisedAddress && this.ssdp)) return;
      await this.ssdp?.stop();
      this.ssdp = undefined;
      this.advertisedAddress = undefined;
      if (!address) return;
      const { default: createSsdp } = await import('@achingbrain/ssdp');
      const bus = await createSsdp({
        start: false,
        udn: `uuid:${this.options.uuid}`,
        signature: 'YouTubeTV/3 UPnP/1.1 DIAL/1.7',
        sockets: [{ type: 'udp4', bind: { address: '0.0.0.0', port: 1900 } }],
      });
      bus.on('error', this.options.onError);
      this.ssdp = bus;
      await bus.start();
      if (this.stopping) { await bus.stop(); return; }
      await bus.advertise({
        usn: SERVICE,
        ipv4: true,
        ipv6: false,
        location: { udp4: `http://${address}:${this.actualPort}/description.xml`, udp6: '' },
        details: {},
      });
      this.advertisedAddress = address;
    } catch (error) {
      this.options.onError(asError(error));
      await this.ssdp?.stop().catch(() => {});
      this.ssdp = undefined;
    }
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (this.stopping) { response.writeHead(503).end(); return; }
    const pathname = new URL(request.url ?? '/', 'http://localhost').pathname;
    const origin = request.headers.origin;
    if (origin && !/^https:\/\/(?:www\.)?youtube\.com$/.test(origin)) {
      response.writeHead(403).end(); return;
    }
    if (origin) {
      response.setHeader('Access-Control-Allow-Origin', origin);
      response.setHeader('Vary', 'Origin');
    }
    response.setHeader('Access-Control-Expose-Headers', 'Application-URL, Location');
    response.setHeader('Cache-Control', 'no-store');
    const address = request.socket.localAddress?.replace(/^::ffff:/, '') ?? '127.0.0.1';
    const base = `http://${address}:${this.actualPort}`;
    if (request.method === 'OPTIONS') {
      response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      response.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      response.writeHead(204).end(); return;
    }
    if (pathname === '/description.xml' && request.method === 'GET') {
      response.setHeader('Application-URL', `${base}/dial/apps/`);
      this.sendXml(response, `<?xml version="1.0"?><root xmlns="urn:schemas-upnp-org:device-1-0"><specVersion><major>1</major><minor>0</minor></specVersion><device><deviceType>${DEVICE}</deviceType><friendlyName>${xml(this.options.name)}</friendlyName><manufacturer>YouTubeTV contributors</manufacturer><modelName>YouTubeTV</modelName><UDN>uuid:${xml(this.options.uuid)}</UDN></device></root>`);
      return;
    }
    if (pathname === '/dial/apps/YouTube' && request.method === 'GET') {
      const state = this.options.getState();
      this.sendXml(response, `<?xml version="1.0"?><service xmlns="urn:dial-multiscreen-org:schemas:dial" dialVer="1.7"><name>YouTube</name><options allowStop="false"/><state>${state}</state>${state === 'running' ? '<link rel="run" href="run"/>' : ''}</service>`);
      return;
    }
    if (pathname === '/dial/apps/YouTube' && request.method === 'POST') {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > 64 * 1024) { response.writeHead(413).end(); return; }
        chunks.push(chunk);
      }
      const parameters = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
      // One failed launch must not poison later launches; preserve their order.
      const launch = this.launchTail.then(() => {
        if (this.stopping) throw new Error('Receiver is stopping');
        return this.options.onLaunch(parameters);
      });
      this.launchTail = launch.catch(() => {});
      await launch;
      response.setHeader('Location', `${base}/dial/apps/YouTube/run`);
      response.writeHead(201).end(); return;
    }
    if (pathname.startsWith('/dial/apps/YouTube') && request.method === 'DELETE') {
      // A DIAL DELETE cannot identify which Lounge controller disconnected.
      response.setHeader('Allow', 'GET, POST, OPTIONS');
      response.writeHead(405).end(); return;
    }
    response.writeHead(404).end();
  }

  private sendXml(response: ServerResponse, content: string): void {
    response.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8' });
    response.end(content);
  }
}

async function localAddress(interfaceName?: string): Promise<string | undefined> {
  if (interfaceName) return networkInterfaces()[interfaceName]?.find(address => address.family === 'IPv4' && !address.internal)?.address;
  // UDP connect selects the OS route without sending a datagram.
  const socket = createSocket('udp4');
  try {
    return await new Promise<string | undefined>(resolve => {
      socket.once('error', () => resolve(undefined));
      socket.connect(1900, '239.255.255.250', () => resolve(socket.address().address));
    });
  } finally { socket.close(); }
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}
