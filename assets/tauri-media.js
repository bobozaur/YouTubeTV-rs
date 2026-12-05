(() => {
  const session = navigator.mediaSession;
  const metadataProperty = typeof MediaSession === 'function'
    ? Object.getOwnPropertyDescriptor(MediaSession.prototype, 'metadata') : undefined;
  if (!session || !metadataProperty?.set || typeof MediaMetadata !== 'function') return;

  // WebKit registers its MPRIS player only when native metadata has a title.
  // Keep the site-visible metadata on this session while the receiver owns MPRIS.
  let metadata = session.metadata;
  metadataProperty.set.call(session, new MediaMetadata());
  Object.defineProperty(session, 'metadata', {
    enumerable: metadataProperty.enumerable,
    get: () => metadata,
    set(value) {
      if (value !== null && !(value instanceof MediaMetadata)) throw new TypeError('Expected MediaMetadata or null');
      metadata = value;
    },
  });
  // WebKit can collect a MediaSession's JavaScript wrapper and create a fresh
  // one on the next access. Keep the instance carrying our metadata accessor
  // alive for this document and report whether it is still the active session.
  Object.defineProperty(window, '__youtubeTVNativeMedia', {
    get: () => navigator.mediaSession === session,
  });
})();
