export type PlaybackPhase = 'idle' | 'playing' | 'paused' | 'buffering' | 'ended';
export interface PlaybackObservation {
  phase: PlaybackPhase;
  /** True only when the player establishes another queue item exists. */
  hasNext?: boolean;
  intentional?: boolean;
}
export interface PlaybackActions {
  playing(active: boolean): void;
  show(): void;
  hide(): void;
  deliberatePlay(): void;
}

/** Window transitions follow playback intent; ordinary progress never steals focus. */
export class PlaybackCoordinator {
  private phase: PlaybackPhase = 'idle';
  private inhibited = false;
  private hiddenByUser = false;
  private pendingStop?: NodeJS.Timeout;
  constructor(private readonly actions: PlaybackActions, private hideOnPause = true) {}
  setHideOnPause(value: boolean): void { this.hideOnPause = value; }
  userHidden(): void { this.hiddenByUser = true; }
  observe(observation: PlaybackObservation): void {
    if (observation.intentional && observation.phase === 'playing') {
      this.hiddenByUser = false;
      this.actions.deliberatePlay();
    }
    if (observation.phase === 'buffering') {
      // Buffering is part of playback, including advertising/player replacements.
      clearTimeout(this.pendingStop);
      this.phase = 'buffering'; return;
    }
    if (observation.phase === 'playing') {
      clearTimeout(this.pendingStop);
      const starting = !this.inhibited;
      this.phase = 'playing';
      this.setInhibited(true);
      if ((starting || observation.intentional) && !this.hiddenByUser) this.actions.show();
      return;
    }
    if (observation.phase === 'ended' && observation.hasNext !== false) {
      // A DOM ended event alone does not establish the end of a queue.
      this.phase = 'buffering'; return;
    }
    this.phase = observation.phase;
    clearTimeout(this.pendingStop);
    const stop = () => {
      this.setInhibited(false);
      if (this.hideOnPause) this.actions.hide();
    };
    if (observation.intentional || observation.phase === 'ended' || observation.phase === 'idle') stop();
    else this.pendingStop = setTimeout(stop, 300);
  }
  stop(): void { clearTimeout(this.pendingStop); this.setInhibited(false); }
  private setInhibited(active: boolean): void {
    if (this.inhibited === active) return;
    this.inhibited = active; this.actions.playing(active);
  }
}
