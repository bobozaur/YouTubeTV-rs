(() => {
  // The TV app leaves Lounge when a previously visible document goes into the
  // background. A tray receiver stays active independently of its GTK window.
  const isWindowHidden = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden').get.bind(document);
  Object.defineProperties(document, {
    hidden: { value: false },
    visibilityState: { value: 'visible' },
  });

  // A Wayland surface can also stop receiving frames while WebKit still
  // reports it visible. Give native delivery time before running a late frame.
  const request = window.requestAnimationFrame.bind(window);
  const cancel = window.cancelAnimationFrame.bind(window);
  const pending = new Map();
  const interval = 100;
  let timer;

  function scheduleFrameCheck() {
    if (timer !== undefined || !pending.size) return;
    timer = setTimeout(() => {
      timer = undefined;
      const timestamp = performance.now();
      const hidden = isWindowHidden();
      for (const id of [...pending.keys()]) {
        const frame = pending.get(id);
        if (!frame || (!hidden && timestamp - frame.requested < interval)) continue;
        pending.delete(id);
        cancel(id);
        const { callback } = frame;
        try { callback(timestamp); } catch (error) { window.reportError(error); }
      }
      scheduleFrameCheck();
    }, interval);
  }

  window.requestAnimationFrame = callback => {
    const id = request(timestamp => {
      if (pending.delete(id)) callback(timestamp);
    });
    pending.set(id, { callback, requested: performance.now() });
    scheduleFrameCheck();
    return id;
  };
  window.cancelAnimationFrame = id => {
    pending.delete(id);
    cancel(id);
  };
})();
