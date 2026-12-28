import type { SystemVolume } from './lounge';
import { PLAYER_CONTAINER } from './player';

type VolumeListener = (volume: SystemVolume) => void;

interface PlayerApi {
  getVolume(): number;
  isMuted(): boolean;
  setVolume(percent: number): void;
  mute(): void;
  unMute(): void;
  addEventListener(event: string, listener: VolumeListener): void;
  removeEventListener(event: string, listener: VolumeListener): void;
}

interface PlayerInstances {
  createFromWebPlayerContextConfig(target: string | HTMLElement, ...args: unknown[]): PlayerApi;
}

interface PlayerWindow extends Window {
  yt?: { player?: { instances?: PlayerInstances } };
}

// The TV app uses the same Player API for cast commands and volume feedback.
// Apply each cast command to the mixer once, then follow the confirmed level.
// YouTube applies its own loudness correction below this API, on the media element.
export function installSystemVolume(page: PlayerWindow, diagnostic: (code: string) => void) {
  let current: SystemVolume | undefined;
  let listeners = new Set<VolumeListener>();
  let syncPlayer: (() => void) | undefined;

  function notify(listener: VolumeListener) {
    if (!current) return;
    try {
      listener({ ...current });
    } catch {
      diagnostic('player-volume-feedback-unavailable');
    }
  }

  function connect(player: PlayerApi): PlayerApi {
    const subscriptions = new Set<VolumeListener>();
    let ready = false;
    function sync() {
      if (!ready || listeners !== subscriptions || !current) return;
      try {
        const level = Math.round(current.volume);
        if (Math.round(player.getVolume()) !== level) player.setVolume(level);
        // The mixer owns mute. Set the first nonzero level before unmuting.
        if (level > 0 && player.isMuted()) player.unMute();
      } catch {
        diagnostic('player-volume-unavailable');
      }
    }

    // Lounge already delivers absolute, relative and mute requests to the OS.
    // Only the TV app gets this interface; the actual player retains its own API.
    const api: PlayerApi = Object.create(player);
    api.setVolume = api.mute = api.unMute = () => {};
    api.addEventListener = (event, listener) => {
      if (event !== 'onVolumeChange') return player.addEventListener(event, listener);
      subscriptions.add(listener);
      notify(listener);
    };
    api.removeEventListener = (event, listener) => {
      if (event !== 'onVolumeChange') return player.removeEventListener(event, listener);
      subscriptions.delete(listener);
    };
    listeners = subscriptions;
    syncPlayer = sync;
    player.addEventListener('onReady', () => {
      ready = true;
      sync();
    });
    player.addEventListener('onVolumeChange', sync);
    return api;
  }

  // The player script exports its factory before the TV app's load handler runs.
  let installed: PlayerInstances['createFromWebPlayerContextConfig'] | undefined;
  function install() {
    const instances = page.yt?.player?.instances;
    const create = instances?.createFromWebPlayerContextConfig;
    if (!instances || typeof create !== 'function' || create === installed) return;
    installed = function (this: PlayerInstances, target, ...args) {
      const player = create.call(this, target, ...args);
      if ((typeof target === 'string' ? target : target?.id) !== PLAYER_CONTAINER) return player;
      try {
        return connect(player);
      } catch {
        diagnostic('player-volume-unavailable');
        return player;
      }
    };
    instances.createFromWebPlayerContextConfig = installed;
  }
  page.document.addEventListener('load', event => {
    if ((event.target as Element)?.tagName === 'SCRIPT') install();
  }, true);
  install();

  return {
    get current() { return current; },
    update({ volume, muted }: SystemVolume) {
      const level = Math.min(100, volume);
      if (current?.volume === level && current.muted === muted) return;
      current = { volume: level, muted };
      syncPlayer?.();
      listeners.forEach(notify);
    },
  };
}
