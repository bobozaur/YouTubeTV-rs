export function dialPairing(parameters: URLSearchParams): {
  code: string; theme: 'cl' | 'm' | null; themeUrl?: string; receiptUrl?: string;
} | undefined {
  const codeName = parameters.get('pairingCode') ? 'pairingCode' : 'reversePairingCode';
  const code = parameters.get(codeName), theme = parameters.get('theme');
  if (!code || (theme !== null && theme !== 'cl' && theme !== 'm')) return;
  if (theme === null) return { code, theme };
  const url = new URL('https://www.youtube.com/tv');
  url.searchParams.set(codeName, code);
  url.searchParams.set('theme', theme);
  for (const name of ['dialLaunch', 'topic']) {
    const value = parameters.get(name);
    if (value !== null) url.searchParams.set(name, value);
  }
  const receiptUrl = url.href;
  url.searchParams.delete(codeName);
  return { code, theme, themeUrl: url.href, receiptUrl };
}

export type PlaybackPhase = 'idle' | 'playing' | 'paused' | 'buffering' | 'ended';

export type PageEvent =
  | { type: 'ready'; build: string; protocol: 'qualified' | 'observing' | 'unsupported'; detail?: string }
  | { type: 'play-requested' }
  | { type: 'playback'; phase: PlaybackPhase; intentional?: boolean; hasNext?: boolean }
  | { type: 'media'; track: PageMediaTrack | null }
  | { type: 'volume'; percent?: number; delta?: number; muted?: boolean }
  | { type: 'controllers'; count: number; known: boolean }
  | { type: 'pair-in-place'; url: string }
  | { type: 'pair-failed'; url: string }
  | { type: 'final-disconnect' }
  | { type: 'diagnostic'; code: string };

export type PageCommand =
  | { type: 'pair'; parameters: string; registerOnly?: boolean }
  | { type: 'play' | 'pause' | 'toggle' | 'next' | 'previous' }
  | { type: 'seek'; seconds: number; videoId?: string }
  | { type: 'system-volume'; volume: number; muted: boolean };

export interface PageMediaTrack {
  id: string;
  title: string;
  artist?: string;
  playback: 'playing' | 'paused';
  canNext: boolean;
  canPrevious: boolean;
  canSeek: boolean;
  position?: { seconds: number; duration: number; rate: number };
}

export function parsePageEvent(value: unknown): PageEvent | undefined {
  if (!value || typeof value !== 'object') return;
  const v = value as Record<string, unknown>;
  switch (v.type) {
    case 'ready':
      if (typeof v.build !== 'string' || v.build.length > 150 || !['qualified', 'observing', 'unsupported'].includes(String(v.protocol))) return;
      return { type: 'ready', build: v.build, protocol: v.protocol as 'qualified' | 'observing' | 'unsupported',
        ...(typeof v.detail === 'string' ? { detail: v.detail.slice(0, 200) } : {}) };
    case 'play-requested': return { type: 'play-requested' };
    case 'playback':
      if (!['idle', 'playing', 'paused', 'buffering', 'ended'].includes(String(v.phase))) return;
      return { type: 'playback', phase: v.phase as PlaybackPhase,
        ...(typeof v.intentional === 'boolean' ? { intentional: v.intentional } : {}),
        ...(typeof v.hasNext === 'boolean' ? { hasNext: v.hasNext } : {}) };
    case 'media': {
      if (v.track === null) return { type: 'media', track: null };
      if (!v.track || typeof v.track !== 'object') return;
      const { id, title, artist, playback, canNext, canPrevious, canSeek, position } = v.track as Record<string, unknown>;
      if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(id) || typeof title !== 'string'
        || (playback !== 'playing' && playback !== 'paused') || typeof canNext !== 'boolean'
        || typeof canPrevious !== 'boolean' || typeof canSeek !== 'boolean') return;
      const track: PageMediaTrack = { id, title: title.replaceAll('\0', '').slice(0, 512), playback, canNext, canPrevious, canSeek: false };
      if (typeof artist === 'string') track.artist = artist.replaceAll('\0', '').slice(0, 512);
      if (position && typeof position === 'object') {
        const { seconds, duration, rate } = position as Record<string, unknown>;
        if (typeof duration === 'number' && Number.isFinite(duration) && duration > 0
          && typeof seconds === 'number' && seconds >= 0 && seconds <= duration
          && typeof rate === 'number' && Number.isFinite(rate) && rate > 0) {
          track.position = { seconds, duration, rate };
          track.canSeek = canSeek;
        }
      }
      return { type: 'media', track };
    }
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
    case 'pair-in-place':
    case 'pair-failed':
      if (typeof v.url === 'string' && v.url.startsWith('https://www.youtube.com/tv?') && v.url.length <= 1_000_000)
        return { type: v.type, url: v.url };
      return;
    case 'final-disconnect': return { type: 'final-disconnect' };
    case 'diagnostic':
      if (typeof v.code === 'string' && /^[a-z0-9-]{1,100}$/.test(v.code)) return { type: 'diagnostic', code: v.code };
      return;
  }
}
