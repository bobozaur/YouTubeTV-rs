import { build } from 'esbuild';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';

const output = 'dist/tauri';
await mkdir(output, { recursive: true });
const settingsHtml = await readFile('assets/settings.html', 'utf8');

await Promise.all([
  build({
    entryPoints: {
      page: 'src/page.ts',
      bridge: 'src/tauri-page.ts',
      'settings-ui': 'src/settings-ui.ts',
    },
    outdir: output,
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'safari16.4',
  }),
  // WebKitGTK routes local Tauri invokes through its custom IPC scheme.
  writeFile(`${output}/settings.html`, settingsHtml.replace("connect-src 'none'", 'connect-src ipc:')),
  cp('assets/settings.css', `${output}/settings.css`),
]);

execFileSync('rsvg-convert', ['--width', '512', '--height', '512', '--output', `${output}/icon.png`, 'assets/icon.svg']);
