import type { PlaybackPhase } from './playback';

export type PageEvent =
  | { type: 'ready'; build: string; protocol: 'qualified' | 'observing' | 'unsupported'; detail?: string }
  | { type: 'playback'; phase: PlaybackPhase; intentional?: boolean; hasNext?: boolean }
  | { type: 'volume'; percent?: number; delta?: number; muted?: boolean }
  | { type: 'controllers'; count: number; known: boolean }
  | { type: 'final-disconnect' }
  | { type: 'diagnostic'; code: string };

export type PageCommand =
  | { type: 'pair'; parameters: string }
  | { type: 'play' | 'pause' | 'toggle' | 'next' | 'previous' }
  | { type: 'seek'; seconds: number }
  | { type: 'system-volume'; volume: number; muted: boolean };

export function parsePageEvent(value: unknown): PageEvent | undefined {
  if (!value || typeof value !== 'object') return;
  const v = value as Record<string, unknown>;
  switch (v.type) {
    case 'ready':
      if (typeof v.build !== 'string' || v.build.length > 150 || !['qualified', 'observing', 'unsupported'].includes(String(v.protocol))) return;
      return { type: 'ready', build: v.build, protocol: v.protocol as 'qualified' | 'observing' | 'unsupported',
        ...(typeof v.detail === 'string' ? { detail: v.detail.slice(0, 200) } : {}) };
    case 'playback':
      if (!['idle', 'playing', 'paused', 'buffering', 'ended'].includes(String(v.phase))) return;
      return { type: 'playback', phase: v.phase as PlaybackPhase,
        ...(typeof v.intentional === 'boolean' ? { intentional: v.intentional } : {}),
        ...(typeof v.hasNext === 'boolean' ? { hasNext: v.hasNext } : {}) };
    case 'volume': {
      const event: PageEvent = { type: 'volume' };
      if (typeof v.percent === 'number' && Number.isFinite(v.percent) && v.percent >= 0 && v.percent <= 100) event.percent = v.percent;
      if (typeof v.delta === 'number' && Number.isFinite(v.delta) && Math.abs(v.delta) <= 100) event.delta = v.delta;
      if (typeof v.muted === 'boolean') event.muted = v.muted;
      return Object.keys(event).length > 1 ? event : undefined;
    }
    case 'controllers':
      if (typeof v.count === 'number' && Number.isInteger(v.count) && v.count >= 0 && v.count < 10000 && typeof v.known === 'boolean')
        return { type: 'controllers', count: v.count, known: v.known };
      return;
    case 'final-disconnect': return { type: 'final-disconnect' };
    case 'diagnostic':
      if (typeof v.code === 'string' && /^[a-z0-9-]{1,100}$/.test(v.code)) return { type: 'diagnostic', code: v.code };
      return;
  }
}
