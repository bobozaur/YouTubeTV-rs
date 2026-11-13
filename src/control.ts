import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { chmod, lstat, mkdir, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';

export const CONTROL_ACTIONS = ['show', 'hide', 'play', 'pause', 'tv-on', 'tv-off', 'status', 'quit'] as const;
export type ControlAction = typeof CONTROL_ACTIONS[number];
export interface ControlReply { ok: boolean; error?: string; ready?: boolean }

/** The desktop and an SSH session share a user-owned socket, without needing DISPLAY. */
export async function controlSocketPath(): Promise<string> {
  const runtime = process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid!()}`;
  try {
    const info = await lstat(runtime);
    if (info.isDirectory() && !info.isSymbolicLink() && info.uid === process.getuid!()) return join(runtime, 'youtube-tv.sock');
  } catch { /* Users without a logind runtime directory still have a private home. */ }
  const directory = join(homedir(), '.cache', 'YouTubeTV-runtime');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid!()) throw new Error('Private control directory is unavailable');
  await chmod(directory, 0o700);
  return join(directory, 'control.sock');
}

export class ControlServer {
  private server?: Server;
  private filename?: string;
  private readonly clients = new Set<Socket>();
  constructor(private readonly action: (action: ControlAction) => Promise<ControlReply>) {}
  async start(filename?: string): Promise<void> {
    filename ??= await controlSocketPath();
    await mkdir(dirname(filename), { recursive: true, mode: 0o700 });
    try {
      const info = await lstat(filename);
      if (!info.isSocket() || info.uid !== process.getuid!()) throw new Error('Control path is occupied by another file');
      await rm(filename);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    this.server = createServer(socket => {
      this.clients.add(socket);
      socket.once('close', () => this.clients.delete(socket));
      let buffer = '', handled = false;
      socket.setEncoding('utf8'); socket.setTimeout(10_000, () => socket.destroy());
      socket.on('error', () => {});
      socket.on('data', chunk => {
        if (handled) return;
        buffer += chunk;
        if (buffer.length > 1024) { socket.destroy(); return; }
        if (!buffer.includes('\n')) return;
        handled = true;
        socket.setTimeout(30_000);
        const action = buffer.slice(0, buffer.indexOf('\n'));
        if (!(CONTROL_ACTIONS as readonly string[]).includes(action)) {
          socket.end(`${JSON.stringify({ ok: false, error: 'Unknown action' })}\n`); return;
        }
        void this.action(action as ControlAction).catch(() => ({ ok: false, error: 'Receiver action failed' }))
          .then(reply => socket.end(`${JSON.stringify(reply)}\n`));
      });
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(filename, () => { this.server!.off('error', reject); resolve(); });
    });
    this.filename = filename;
    await chmod(filename, 0o600);
  }
  async stop(): Promise<void> {
    for (const socket of this.clients) socket.destroy();
    if (this.server) await new Promise<void>(resolve => this.server!.close(() => resolve()));
    if (this.filename) await rm(this.filename, { force: true });
  }
}

export async function controlRequest(action: ControlAction, filename?: string): Promise<ControlReply> {
  const address = filename ?? await controlSocketPath();
  return new Promise((resolve, reject) => {
    const socket = createConnection(address);
    let buffer = '';
    socket.setEncoding('utf8');
    socket.setTimeout(15_000, () => socket.destroy(new Error('Receiver action timed out')));
    socket.on('error', () => reject(new Error('Receiver control is unavailable')));
    socket.on('connect', () => socket.write(`${action}\n`));
    socket.on('data', chunk => {
      buffer += chunk;
      if (buffer.length > 4096) { socket.destroy(); reject(new Error('Invalid receiver response')); return; }
      if (!buffer.includes('\n')) return;
      try {
        const value: unknown = JSON.parse(buffer.slice(0, buffer.indexOf('\n')));
        if (!value || typeof value !== 'object' || typeof (value as ControlReply).ok !== 'boolean') throw new Error();
        resolve(value as ControlReply);
      } catch { reject(new Error('Invalid receiver response')); }
      socket.end();
    });
    socket.on('end', () => { if (!buffer.includes('\n')) reject(new Error('Receiver closed without a reply')); });
  });
}
