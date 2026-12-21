import { controllerIds, observeLounge, volumeIntent } from './lounge';
import { Player } from './player';
import type { PageCommand, PageEvent } from './protocol';
import { installSystemVolume } from './volume';

interface PageWindow extends Window {
  h5vcc?: unknown;
}

const ORIGIN = 'https://www.youtube.com';
// The DIAL code can be redeemed as soon as the registration reaches Google.
// Give a newly registered sender time to join before changing an idle theme.
const JOIN_INTERVAL_MS = 15_000;

export function installPageAdapter(page: PageWindow & typeof globalThis): void {
  const emit = (event: PageEvent) => page.postMessage({ channel: 'youtube-tv:page', event }, ORIGIN);
  const player = new Player(page, emit);
  const volume = installSystemVolume(page, code => emit({ type: 'diagnostic', code }));
  let pending: { id: string; code: string; until: number } | undefined;
  const startup = new URL(page.location.href).searchParams;
  let startupRegistration: { codes: string[]; registered: boolean } | undefined;
  let registeredScreen = false;
  let awaitingSender = 0;
  let controllers: string[] = [];
  let membershipOnChannel = false;
  let uncertainEmpty = false;
  const listeners = new Set<(link: string) => void>();

  // Cobalt's documented platform contract is available before the TV app's
  // scripts start. Launches go to the app's registered callback.
  if (!page.h5vcc) {
    Object.defineProperty(page, 'h5vcc', { value: { runtime: {
      initialDeepLink: '',
      onDeepLink: { addListener(listener: (link: string) => void) {
        if (typeof listener === 'function') listeners.add(listener);
      } },
    } } });
  }

  function result(id: string, registered: boolean, problem?: string): void {
    if (problem) emit({ type: 'diagnostic', code: problem });
    emit({ type: 'pair-result', id, registered });
  }

  function membership(ids: string[] | undefined): void {
    if (!ids || (!ids.length && controllers.length && !membershipOnChannel)) {
      uncertainEmpty = !!ids;
      emit({ type: 'controllers', count: controllers.length, known: false });
      return;
    }
    const final = controllers.length > 0 && ids.length === 0;
    if (ids.some(id => !controllers.includes(id))) awaitingSender = 0;
    controllers = ids;
    membershipOnChannel = true;
    uncertainEmpty = false;
    emit({ type: 'controllers', count: ids.length, known: true });
    if (final) {
      player.finalDisconnect();
      emit({ type: 'final-disconnect' });
    }
  }

  observeLounge(page.XMLHttpRequest, ORIGIN, {
    registration(codes, registered) {
      if (registered) registeredScreen = true;
      if (!pending) {
        // Google strips the code from the URL on redirect, so only observe
        // what this document actually posted to its registration endpoint.
        if (startupRegistration === undefined) startupRegistration = { codes, registered };
        return;
      }
      if (!codes.includes(pending.code)) return;
      const { id } = pending;
      pending = undefined;
      if (registered) awaitingSender = page.performance.now() + JOIN_INTERVAL_MS;
      result(id, registered, registered ? undefined : 'lounge-pairing-registration-failed');
    },
    incoming(action, fields) {
      if (action === 'loungeStatus') membership(controllerIds(fields.devices));
      else if (action === 'remoteDisconnected' && uncertainEmpty && controllers.length === 1
        && fields.id === controllers[0]) {
        membershipOnChannel = true;
        membership([]);
      } else if (action === 'setVolume') {
        const requested = volumeIntent(fields);
        if (requested) emit(requested);
      } else player.remote(action, fields);
    },
    outgoing(action, fields) { player.report(action, fields); },
    disconnected() {
      membershipOnChannel = false;
      membership(undefined);
    },
    volume: () => volume.current,
  });

  function pair(command: Extract<PageCommand, { type: 'pair' }>): void {
    const form = new URLSearchParams(command.parameters);
    const codeKey = form.get('pairingCode') ? 'pairingCode' : 'reversePairingCode';
    const code = form.get(codeKey);
    const theme = form.get('theme');
    if (!code || (theme !== null && theme !== 'cl' && theme !== 'm')) {
      result(command.id, false, 'unsupported-pairing-parameters');
      return;
    }
    const currentTheme = startup.get('theme') ?? 'cl';
    const switching = theme !== null && theme !== currentTheme;
    const now = page.performance.now();
    const request = { id: command.id, code, until: now + JOIN_INTERVAL_MS };
    if (command.confirmOnly) {
      // Registration belongs to the TV application's startup path. The
      // request can finish before the native handoff reaches this document.
      if (switching) {
        result(command.id, false, 'pairing-theme-navigation-mismatch');
      } else if (startupRegistration?.codes.includes(code)) {
        const { registered } = startupRegistration;
        if (registered && !controllers.length) awaitingSender = now + JOIN_INTERVAL_MS;
        result(command.id, registered, registered ? undefined : 'lounge-pairing-registration-failed');
      } else {
        pending = request;
      }
      return;
    }
    const idle = !controllers.length && !player.engaged && now >= Math.max(awaitingSender, pending?.until ?? 0);
    // A cold TV page can install the callback before its Lounge screen is
    // usable. The TV startup URL lets the page register during its own startup.
    if (idle && (!registeredScreen || switching || !listeners.size)) {
      page.location.replace(new URL('/tv?' + form.toString(), ORIGIN).href);
      return;
    }
    if (!listeners.size) {
      result(command.id, false, 'cobalt-deep-link-unavailable');
      return;
    }

    // The TV page can act on dialLaunch and topic even during a deep link.
    // Pair in the running theme and let YouTube handle theme compatibility on bind.
    const link = new URLSearchParams({ [codeKey]: code, theme: currentTheme });
    pending = request;
    try {
      for (const listener of listeners) listener('cobalt-dial:?' + link.toString());
    } catch {
      pending = undefined;
      result(command.id, false, 'cobalt-deep-link-delivery-failed');
    }
  }

  page.addEventListener('message', event => {
    if (event.source !== page || event.origin !== ORIGIN || event.data?.channel !== 'youtube-tv:host') return;
    const command = event.data.command as PageCommand | undefined;
    if (!command) return;
    if (command.type === 'pair') pair(command);
    else if (command.type === 'system-volume') {
      if (Number.isFinite(command.volume) && command.volume >= 0 && typeof command.muted === 'boolean') {
        volume.update(command);
      }
    } else player.control(command);
  });

  page.addEventListener('keydown', event => {
    if (!event.isTrusted || event.ctrlKey || event.altKey || event.metaKey
      || (event.target instanceof page.Element && event.target.closest('input, textarea, select, [contenteditable="true"]'))) return;
    let request: Extract<PageEvent, { type: 'volume' }> | undefined;
    if (event.key === '+' || event.key === '=') request = { type: 'volume', delta: 5 };
    else if (event.key === '-') request = { type: 'volume', delta: -5 };
    else if (event.key.toLowerCase() === 'm' && volume.current) request = { type: 'volume', muted: !volume.current.muted };
    if (request) {
      event.preventDefault();
      event.stopImmediatePropagation();
      emit(request);
    }
  }, true);

  const ready = () => {
    const build = [...page.document.scripts].map(script => script.src.match(/\/k=([^/]+)\/.*\/m=(?:base|main)(?:$|[,&])/))
      .find(match => match)?.[1];
    emit({ type: 'ready', build });
  };
  if (page.document.readyState === 'loading') page.document.addEventListener('DOMContentLoaded', ready, { once: true });
  else ready();
}

if (typeof window !== 'undefined' && location.origin === ORIGIN) installPageAdapter(window);
