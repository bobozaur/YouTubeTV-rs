export type PlaybackPhase = 'idle' | 'playing' | 'paused' | 'buffering' | 'ended';

export type PageEvent =
  | { type: 'ready'; build?: string }
  | { type: 'play-requested' }
  | { type: 'pause-result'; id: string; paused: boolean }
  | { type: 'playback'; phase: PlaybackPhase; intentional?: boolean; hasNext?: boolean; advertisement?: boolean }
  | { type: 'media'; track: PageMediaTrack | null }
  | { type: 'volume'; percent?: number; delta?: number; muted?: boolean }
  | { type: 'controllers'; count: number; known: boolean }
  | { type: 'pair-result'; id: string; registered: boolean }
  | { type: 'final-disconnect' }
  | { type: 'diagnostic'; code: string };

export type PageCommand =
  | { type: 'pair'; id: string; parameters: string; confirmOnly?: boolean }
  | { type: 'play' | 'pause' | 'toggle' | 'next' | 'previous' }
  | { type: 'confirm-pause'; id: string }
  | { type: 'seek'; seconds: number; videoId: string }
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

export function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

export function parsePageEvent(value: unknown): PageEvent | undefined {
  const v = record(value);
  if (!v) return;
  switch (v.type) {
    case 'ready':
      return { type: 'ready', ...(typeof v.build === 'string' && /^[a-zA-Z0-9._-]{1,150}$/.test(v.build)
        ? { build: v.build } : {}) };
    case 'play-requested': return { type: 'play-requested' };
    case 'pause-result':
      if (typeof v.id === 'string' && /^[a-f0-9-]{36}$/.test(v.id) && typeof v.paused === 'boolean')
        return { type: 'pause-result', id: v.id, paused: v.paused };
      return;
    case 'playback':
      if (!['idle', 'playing', 'paused', 'buffering', 'ended'].some(phase => phase === v.phase)) return;
      return { type: 'playback', phase: v.phase as PlaybackPhase,
        ...(typeof v.intentional === 'boolean' ? { intentional: v.intentional } : {}),
        ...(v.advertisement === true ? { advertisement: true } : {}),
        ...(typeof v.hasNext === 'boolean' ? { hasNext: v.hasNext } : {}) };
    case 'media': {
      if (v.track === null) return { type: 'media', track: null };
      const track = record(v.track);
      if (!track) return;
      const { id, title, artist, playback, canNext, canPrevious, canSeek, position } = track;
      if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(id) || typeof title !== 'string'
        || (playback !== 'playing' && playback !== 'paused') || typeof canNext !== 'boolean'
        || typeof canPrevious !== 'boolean' || typeof canSeek !== 'boolean') return;
      const result: PageMediaTrack = { id, title: title.replaceAll('\0', '').slice(0, 512), playback, canNext, canPrevious, canSeek: false };
      if (typeof artist === 'string') result.artist = artist.replaceAll('\0', '').slice(0, 512);
      const time = record(position);
      if (time) {
        const { seconds, duration, rate } = time;
        if (typeof duration === 'number' && Number.isFinite(duration) && duration > 0
          && typeof seconds === 'number' && seconds >= 0 && seconds <= duration
          && typeof rate === 'number' && Number.isFinite(rate) && rate > 0) {
          result.position = { seconds, duration, rate };
          result.canSeek = canSeek;
        }
      }
      return { type: 'media', track: result };
    }
    case 'volume': {
      const percent = typeof v.percent === 'number' && v.percent >= 0 && v.percent <= 100 ? v.percent : undefined;
      const delta = typeof v.delta === 'number' && Math.abs(v.delta) <= 100 ? v.delta : undefined;
      const muted = typeof v.muted === 'boolean' ? v.muted : undefined;
      if (percent !== undefined || delta !== undefined || muted !== undefined)
        return { type: 'volume', percent, delta, muted };
      return;
    }
    case 'controllers':
      if (typeof v.count === 'number' && Number.isInteger(v.count) && v.count >= 0 && v.count < 10000 && typeof v.known === 'boolean')
        return { type: 'controllers', count: v.count, known: v.known };
      return;
    case 'pair-result':
      if (typeof v.id === 'string' && /^[a-f0-9-]{36}$/.test(v.id) && typeof v.registered === 'boolean')
        return { type: 'pair-result', id: v.id, registered: v.registered };
      return;
    case 'final-disconnect': return { type: 'final-disconnect' };
    case 'diagnostic':
      if (typeof v.code === 'string' && /^[a-z0-9-]{1,100}$/.test(v.code)) return { type: 'diagnostic', code: v.code };
      return;
  }
}
