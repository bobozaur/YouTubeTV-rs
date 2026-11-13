import { build } from 'esbuild';
import { cp, mkdir } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';

await mkdir('dist', { recursive: true });
await Promise.all([
  // SSDP uses import.meta.url to resolve its runtime assets; retain its ESM package.
  build({ entryPoints: ['src/main.ts'], outfile: 'dist/main.cjs', bundle: true, platform: 'node', format: 'cjs', target: 'node24', external: ['electron', '@achingbrain/ssdp'], sourcemap: true }),
  build({ entryPoints: ['src/control-client.ts'], outfile: 'dist/control-client.cjs', bundle: true, platform: 'node', format: 'cjs', target: 'node24' }),
  build({ entryPoints: ['src/preload.ts'], outfile: 'dist/preload.cjs', bundle: true, platform: 'node', format: 'cjs', target: 'node24', external: ['electron'] }),
  build({ entryPoints: ['src/settings-preload.ts'], outfile: 'dist/settings-preload.cjs', bundle: true, platform: 'node', format: 'cjs', target: 'node24', external: ['electron'] }),
  build({ entryPoints: ['src/page.ts'], outfile: 'dist/page.js', bundle: true, platform: 'browser', format: 'iife', target: 'chrome140' }),
  build({ entryPoints: ['src/settings-ui.ts'], outfile: 'dist/settings-ui.js', bundle: true, platform: 'browser', format: 'iife', target: 'chrome140' }),
]);
await Promise.all(['settings.html', 'settings.css'].map(filename => cp(`assets/${filename}`, `dist/${filename}`)));
execFileSync('rsvg-convert', ['--width', '512', '--height', '512', '--output', 'dist/icon.png', 'assets/icon.svg']);
