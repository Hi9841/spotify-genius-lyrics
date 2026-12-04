(() => {
  const key = location.hash.slice(1);
  const connection = document.getElementById('connection');
  const playerEvents = new EventTarget();
  const stateEvents = new EventTarget();
  let snapshot;
  let item;
  let ticker;
  let pollTimer;
  let pending;
  let seeking = false;
  let progressListener;

  function progress() {
    if (!snapshot) return 0;
    const elapsed = snapshot.playing ? Math.max(0, Date.now() - snapshot.updatedAt) * (snapshot.rate || 1) : 0;
    return Math.max(0, Math.min(snapshot.duration || Infinity, snapshot.position + elapsed));
  }

  function refreshTicker() {
    const running = progressListener && snapshot?.playing && !document.hidden;
    if (running && ticker === undefined) ticker = setInterval(() => progressListener({ data: progress() }), 100);
    else if (!running) {
      clearInterval(ticker);
      ticker = undefined;
    }
  }

  function showStatus(status) {
    if (connection.textContent !== status) connection.textContent = status;
  }

  function apply(next) {
    const uri = next ? `spotify:track:windows-${next.key}-${next.duration}` : null;
    const changed = uri !== (item?.uri ?? null);
    snapshot = next;
    if (changed) {
      item = next ? { uri, name: next.title, artists: [{ name: next.artist }], duration: next.duration } : undefined;
      playerEvents.dispatchEvent(new Event('songchange'));
    } else stateEvents.dispatchEvent(new Event('update'));
    refreshTicker();
  }

  function relayRequest(path, init) {
    return fetch(path, { ...init, credentials: 'omit', headers: { 'X-Playback-Key': key } });
  }

  async function seek(time) {
    if (!snapshot?.seekable || seeking) throw new Error('Spotify cannot seek in this track.');
    const track = snapshot.key;
    seeking = true;
    pending?.abort();
    clearTimeout(pollTimer);
    try {
      const params = new URLSearchParams({ track, position: String(time) });
      const response = await relayRequest(`/seek?${params}`, { method: 'POST', signal: AbortSignal.timeout(6000) });
      if (!response.ok) throw new Error('Spotify could not seek.');
      if (snapshot?.key === track) apply({ ...snapshot, position: time, updatedAt: Date.now() });
    } finally {
      seeking = false;
      if (!document.hidden) pollTimer = setTimeout(poll, 400);
    }
  }

  globalThis.Spicetify = {
    Player: {
      get data() { return { item }; },
      origin: { _events: { addListener: stateEvents.addEventListener.bind(stateEvents), removeListener: stateEvents.removeEventListener.bind(stateEvents) } },
      getProgress: progress,
      getDuration: () => snapshot?.duration,
      get seek() { return snapshot?.seekable ? seek : undefined; },
      addEventListener(type, listener) {
        if (type === 'onprogress') {
          progressListener = listener;
          refreshTicker();
        } else playerEvents.addEventListener(type, listener);
      },
      removeEventListener(type, listener) {
        if (type === 'onprogress' && progressListener === listener) {
          progressListener = undefined;
          refreshTicker();
        } else playerEvents.removeEventListener(type, listener);
      },
    },
    showNotification: showStatus,
  };

  async function poll() {
    if (seeking || pending || document.hidden) return;
    const controller = new AbortController();
    pending = controller;
    try {
      const response = await relayRequest('/playback', { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(6000)]) });
      if (!response.ok) throw new Error('Cannot read playback.');
      const next = await response.json();
      apply(next);
      showStatus(next ? `${next.artist} ? Spotify ${next.playing ? 'playing' : 'paused'}` : 'Play a song in Spotify desktop.');
    } catch {
      if (!controller.signal.aborted) {
        apply(null);
        showStatus('Cannot read playback. Open the link from the relay terminal.');
      }
    } finally {
      pending = undefined;
      if (!seeking && !document.hidden) {
        clearTimeout(pollTimer);
        pollTimer = setTimeout(poll, 1000);
      }
    }
  }

  function suspend() {
    pending?.abort();
    clearTimeout(pollTimer);
    clearInterval(ticker);
    ticker = undefined;
  }

  if (!/^[a-f0-9]{48}$/u.test(key)) {
    showStatus('Open the link shown in the relay terminal.');
    return;
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) suspend();
    else void poll();
  });
  window.addEventListener('pagehide', suspend);
  window.addEventListener('pageshow', () => void poll());
  void poll();
})();
