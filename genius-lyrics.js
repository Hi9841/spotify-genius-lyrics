(() => {
  const standalone = location.origin === 'http://127.0.0.1:48762';
  const relay = standalone ? location.origin : 'http://127.0.0.1:48761';
  const genius = 'https://genius.com';
  const route = '/lyrics';
  const nativeButton = '[data-testid="now-playing-bar"] [data-testid="lyrics-button"]';
  const playbar = '.main-nowPlayingBar-extraControls, .main-nowPlayingBar-right';
  const nowPlayingWidget = '[data-testid="now-playing-widget"]';
  const nativeLyricsPanel = '.main-view-container .lyrics-lyrics-container';

  function normalize(text) {
    return text.normalize('NFKD').toLowerCase().replace(/\p{Mark}/gu, '')
      .replace(/[^\p{Letter}\p{Number}]+/gu, ' ').trim();
  }

  function trackTitle(title) {
    return normalize(title.replace(/\s*[([](?:feat\.?|ft\.?)\s+[^)\]]+[)\]]/giu, '')
      .replace(/\s+-\s+(?:(?:19|20)\d{2}\s+)?remaster(?:ed)?(?:\s+(?:19|20)\d{2})?$/iu, ''));
  }

  function parse(html) {
    const template = document.createElement('template');
    template.innerHTML = html;
    return template.content;
  }

  async function request(endpoint, params, signal) {
    const url = `${relay}/${endpoint}?${new URLSearchParams(params)}`;
    let response;
    try {
      response = await fetch(url, { signal, credentials: 'omit', redirect: 'error', cache: 'no-store' });
    } catch {
      throw new Error('Cannot reach the local lyrics relay. Start the relay and try again.');
    }
    if (!response.ok) {
      throw new Error('Cannot read the lyrics source. Try again or open Genius.');
    }
    return response;
  }

  async function fromSources(load, signal) {
    try {
      return { data: await load('genius'), mirror: false };
    } catch {
      signal.throwIfAborted();
      return { data: await load(), mirror: true };
    }
  }

  async function searchSongs(query, signal, source) {
    const response = await request('search', source ? { q: query, source } : { q: query }, signal);
    if (source) {
      const { response: results } = await response.json();
      if (!Array.isArray(results?.sections)) throw new Error('Genius did not return search results.');
      const section = results.sections.find(({ type }) => type === 'song');
      if (!section) return [];
      if (!Array.isArray(section.hits)) throw new Error('Genius did not return search results.');
      return section.hits.flatMap(({ result }) => result && typeof result.title === 'string' ? [{
        title: result.title, artist: result.primary_artist_names ?? result.primary_artist?.name, path: result.path,
      }] : []);
    }
    const results = parse(await response.text()).querySelector('#search-results');
    if (!results) throw new Error('The Genius mirror did not return search results.');
    return [...results.querySelectorAll('a[id="search-item"]')].map((result) => ({
      title: result.querySelector('h3')?.textContent,
      artist: result.querySelector('span')?.textContent,
      path: result.getAttribute('href'),
    }));
  }

  async function readLyrics(path, signal, source) {
    const response = await request('song', source ? { path, source } : { path }, signal);
    const page = parse(await response.text());
    page.querySelectorAll('script, style, noscript, [data-exclude-from-selection="true"]')
      .forEach((element) => element.remove());
    const containers = [...page.querySelectorAll('[data-lyrics-container="true"]')];
    const legacy = page.querySelector('#lyrics');
    const sections = containers.length ? containers : legacy ? [legacy] : [];
    const text = sections.map((section) => {
      section.querySelectorAll('br').forEach((lineBreak) => lineBreak.replaceWith('\n'));
      return section.textContent.trim();
    }).filter(Boolean).join('\n\n');
    if (!text) throw new Error('Cannot read the lyrics page. Try again or open Genius.');
    return text;
  }

  async function getLyrics(track, signal) {
    const query = `${track.artist} ${track.title}`;
    const { data: songs } = await fromSources((source) => searchSongs(query, signal, source), signal);

    const title = trackTitle(track.title);
    const artist = normalize(track.artist);
    const song = songs.find(({ title: resultTitle, artist: credits, path }) => {
      if (!resultTitle || typeof credits !== 'string' || typeof path !== 'string') return false;
      const primaryArtist = credits.split(/\s+\((?:feat\.?|ft\.?)\s+/iu)[0];
      const matchesArtist = normalize(primaryArtist) === artist ||
        primaryArtist.split(/\s+(?:&|and|x)\s+|,\s+/iu).some((name) => normalize(name) === artist);
      return trackTitle(resultTitle) === title && matchesArtist && /^\/[\p{Letter}\p{Number}._~%'-]+-lyrics$/u.test(path);
    });
    if (!song) return null;

    const { path } = song;
    const { data: text, mirror } = await fromSources((source) => readLyrics(path, signal, source), signal);
    return { text, url: `${genius}${path}`, mirror };
  }

  function parseLrc(text) {
    return text.split(/\r?\n/u).flatMap((row) => {
      const stamps = [...row.matchAll(/\[(\d{1,3}):([0-5]\d)(?:\.(\d{1,3}))?\]/gu)];
      if (!stamps.length || stamps[0].index !== 0) return [];
      const last = stamps.at(-1);
      const words = row.slice(last.index + last[0].length).trim();
      return stamps.map(([, minutes, seconds, fraction = '']) => ({
        words, start: Number(minutes) * 60000 + Number(seconds) * 1000 + Number(fraction.padEnd(3, '0')),
      }));
    });
  }

  function lyricKey(words) {
    return normalize(words.replace(/['\u2019]/gu, ''));
  }

  function orderedMatches(current, reference, sameLine) {
    const pairs = new Map();
    if (current.length > 400 || reference.length > 400) return pairs;
    const lengths = Array.from({ length: current.length + 1 }, () => new Uint16Array(reference.length + 1));
    for (let line = current.length - 1; line >= 0; line--) {
      for (let cue = reference.length - 1; cue >= 0; cue--) {
        lengths[line][cue] = sameLine(current[line], reference[cue]) ? 1 + lengths[line + 1][cue + 1] :
          Math.max(lengths[line + 1][cue], lengths[line][cue + 1]);
      }
    }
    let line = 0;
    let cue = 0;
    while (line < current.length && cue < reference.length) {
      if (sameLine(current[line], reference[cue])) {
        pairs.set(reference[cue].index, current[line].index);
        line++;
        cue++;
      } else if (lengths[line + 1][cue] >= lengths[line][cue + 1]) line++;
      else cue++;
    }
    return pairs;
  }

  function matchLines(text, cues) {
    const keys = (words, index) => ({ index, key: lyricKey(words), main: lyricKey(words.replace(/\([^()]*\)/gu, '')) });
    const timeline = cues.filter(({ start, words }) => Number.isFinite(start) && start >= 0 && typeof words === 'string')
      .sort((left, right) => left.start - right.start);
    const current = lyricRows(text).map(({ words, line }) => keys(words, line)).filter(({ key }) => key);
    const reference = timeline.map(({ words }, index) => keys(words, index)).filter(({ key }) => key);
    const pairs = orderedMatches(current, reference, (left, right) => left.key === right.key || (!!left.main && left.main === right.main));
    if (pairs.size < Math.max(2, current.length * 0.7, reference.length * 0.7)) return null;
    return timeline.map(({ start }, index) => ({ start, line: pairs.get(index) ?? -1 }));
  }

  async function sha256(text) {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
    return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  async function remapAudioLines(rows, lineHashes) {
    if (!Array.isArray(lineHashes) || !lineHashes.length || lineHashes.length > 400 || rows.length > 400) return null;
    let previous = -1;
    for (const { index, key } of lineHashes) {
      if (!Number.isSafeInteger(index) || index <= previous || !/^[a-f0-9]{64}$/u.test(key)) return null;
      previous = index;
    }
    const current = await Promise.all(rows.map(async ({ words, line }) => ({ index: line, key: await sha256(lyricKey(words)) })));
    return orderedMatches(current, lineHashes, (left, right) => left.key === right.key);
  }

  async function getAudioTiming(track, text, signal) {
    const id = track.uri.match(/^spotify:track:([A-Za-z0-9]{22})$/u)?.[1];
    if (!id || !(track.duration > 0)) return null;
    try {
      const response = await fetch(`${relay}/timing?${new URLSearchParams({ id })}`, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(1300)]), credentials: 'omit', redirect: 'error',
      });
      if (!response.ok) return null;
      const { duration, lyricsSha256, positions, lineHashes } = await response.json();
      if (!Number.isFinite(duration) || Math.abs(duration - track.duration) > 750 ||
        !Array.isArray(positions) || positions.length > 800) return null;

      const rows = lyricRows(text);
      const exact = await sha256(text.replace(/\r\n/gu, '\n')) === lyricsSha256;
      const remapped = exact ? null : await remapAudioLines(rows, lineHashes);
      if (!exact && !remapped) return null;
      const originalRows = new Set((exact ? rows.map(({ line }) => line) : lineHashes.map(({ index }) => index)));

      let lastStart = -1;
      let lastLine = -1;
      let matched = 0;
      const aligned = [];
      for (const { start, line } of positions) {
        if (!Number.isInteger(start) || start <= lastStart || start >= track.duration ||
          (line !== -1 && (!originalRows.has(line) || line <= lastLine))) return null;
        lastStart = start;
        if (line !== -1) lastLine = line;
        const currentLine = exact ? line : remapped.get(line) ?? -1;
        aligned.push({ start, line: currentLine });
        if (currentLine !== -1) matched++;
      }
      if (!matched || matched < Math.max(rows.length, originalRows.size) * 0.8) return null;
      return { positions: aligned, audio: true, partial: matched < rows.length };
    } catch {
      return null;
    }
  }

  async function getTiming(track, text, signal) {
    const generated = await getAudioTiming(track, text, signal);
    if (generated) return { timing: generated };
    if (signal.aborted) return {};
    let hasCues = false;
    let lookupFailed = false;
    function match(cues, source) {
      hasCues ||= cues.length > 0;
      const positions = matchLines(text, cues);
      return positions ? { positions, source } : null;
    }

    try {
      const cosmos = globalThis.Spicetify?.CosmosAsync;
      const id = track.uri.match(/^spotify:track:([\da-z]+)$/iu)?.[1];
      if (cosmos && id) {
        const url = `https://spclient.wg.spotify.com/color-lyrics/v2/track/${id}?format=json&vocalRemoval=false&market=from_token`;
        const timeout = AbortSignal.any([signal, AbortSignal.timeout(3500)]);
        const expired = new Promise((resolve) => timeout.addEventListener('abort', () => resolve(null), { once: true }));
        const response = await Promise.race([cosmos.get(url), expired]);
        lookupFailed = timeout.aborted;
        const lyrics = response?.lyrics;
        if (lyrics?.syncType === 'LINE_SYNCED' && lyrics.capStatus !== 'CAPPED' && Array.isArray(lyrics.lines)) {
          const timing = match(lyrics.lines.map(({ startTimeMs, words }) => ({ start: Number(startTimeMs), words })), 'Spotify');
          if (timing) return { timing };
        }
      } else lookupFailed = true;
    } catch (error) {
      lookupFailed = Number(error?.status ?? error?.statusCode) !== 404;
    }

    if (signal.aborted) return {};
    if (track.duration > 0) {
      try {
        const duration = Math.round(track.duration / 1000);
        const params = new URLSearchParams({ track_name: track.title, artist_name: track.artist, duration: String(duration) });
        const response = await fetch(`https://lrclib.net/api/get?${params}`, {
          signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]), credentials: 'omit', redirect: 'error',
        });
        if (response.ok) {
          const lyrics = await response.json();
          if (typeof lyrics.syncedLyrics === 'string' && Number.isFinite(lyrics.duration) &&
            Math.abs(lyrics.duration - duration) <= 3) {
            const timing = match(parseLrc(lyrics.syncedLyrics), 'LRCLIB');
            if (timing) return { timing };
          }
        } else lookupFailed ||= response.status !== 404;
      } catch {
        lookupFailed = true;
      }
    } else if (!standalone) lookupFailed = true;
    return { timingStatus: hasCues ? 'The available timestamps do not match the Genius lyrics.' : lookupFailed ?
      'Could not check all timing sources.' : 'No timestamps found for this recording.' };
  }

  function lyricRows(text) {
    return text.split(/\r?\n/u).map((words, line) => ({ words: words.trim(), line }))
      .filter(({ words }) => !/^\[.*\]$/u.test(words) && normalize(words));
  }

  function localTiming(rows, times) {
    return { positions: rows.map(({ line }, index) => ({ start: times[index], line })), local: true };
  }

  function timingKey(track) {
    return `genius-lyrics:timing:v1:${track.uri}`;
  }

  function savedTiming(track, text) {
    try {
      const saved = JSON.parse(localStorage.getItem(timingKey(track)));
      if (typeof saved?.text !== 'string' || !Array.isArray(saved.times)) return null;
      const rows = lyricRows(text);
      const reference = saved.text === text ? rows : lyricRows(saved.text);
      if (!rows.length || saved.times.length !== reference.length || !saved.times.every((time, index) =>
        Number.isFinite(time) && time >= 0 && (!index || time > saved.times[index - 1]))) return null;
      if (saved.text === text) return localTiming(rows, saved.times);
      const keys = ({ words, line }) => ({ key: lyricKey(words), index: line });
      const pairs = orderedMatches(rows.map(keys), reference.map(keys), (left, right) => left.key === right.key);
      if (pairs.size < Math.max(rows.length, reference.length) * 0.8) return null;
      return { local: true, partial: pairs.size < rows.length,
        positions: reference.map(({ line }, index) => ({ start: saved.times[index], line: pairs.get(line) ?? -1 })) };
    } catch {
      return null;
    }
  }

  function playerNumber(player, method) {
    try {
      const value = player?.[method]?.();
      return Number.isFinite(value) ? value : null;
    } catch {
      return null;
    }
  }

  function currentTrack(player) {
    const item = player?.data?.item ?? player?.origin?._state?.item;
    if (item?.uri?.startsWith('spotify:track:')) {
      const title = item.metadata?.title || item.name;
      const artist = item.metadata?.artist_name || item.artists?.[0]?.name;
      const metadataDuration = Number(item.duration?.milliseconds ?? item.metadata?.duration ?? item.duration ?? player?.data?.duration);
      const duration = metadataDuration > 0 ? metadataDuration : playerNumber(player, 'getDuration');
      if (title && artist) return { uri: item.uri, title, artist, duration };
    }

    const widget = document.querySelector(nowPlayingWidget);
    const link = widget?.querySelector('.main-trackInfo-name a[href^="/track/"], a.main-trackInfo-name[href^="/track/"]');
    const id = link?.getAttribute('href').match(/^\/track\/([\da-z]+)(?:[/?#]|$)/iu)?.[1];
    const title = link?.textContent.trim();
    const artist = widget?.querySelector('.main-trackInfo-artists a[href^="/artist/"]')?.textContent.trim();
    const duration = playerNumber(player, 'getDuration');
    return id && title && artist ? { uri: `spotify:track:${id}`, title, artist, duration, widget } : null;
  }

  function actionButton(label) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    return button;
  }

  function centreLyricLine(line) {
    const main = line.closest('.main-view-container');
    if (!main) return;
    for (let viewport = line.parentElement; viewport !== main.parentElement; viewport = viewport.parentElement) {
      if (viewport.scrollHeight <= viewport.clientHeight || !/^(auto|scroll|overlay)$/u.test(getComputedStyle(viewport).overflowY)) continue;
      const bounds = line.getBoundingClientRect();
      const origin = viewport.getBoundingClientRect().top + viewport.clientTop;
      const top = viewport.scrollTop + bounds.top + bounds.height / 2 - origin - viewport.clientHeight * 0.42;
      const behavior = matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth';
      viewport.scrollTo({ top, behavior });
      return;
    }
  }

  function createTimingEditor() {
    const element = document.createElement('div');
    element.className = 'genius-timing-editor';
    element.hidden = true;
    const instructions = document.createElement('p');
    instructions.textContent = 'Start the song from the beginning. Select Mark line when each line starts. You can press Space with the button in focus.';
    const actions = document.createElement('div');
    actions.className = 'genius-lyrics-actions';
    const mark = actionButton('Mark line');
    mark.dataset.primary = '';
    const undo = actionButton('Undo');
    const cancel = actionButton('Cancel');
    const preview = document.createElement('div');
    preview.setAttribute('aria-live', 'polite');
    const count = document.createElement('p');
    const line = document.createElement('p');
    line.className = 'genius-timing-line';
    line.dir = 'auto';
    const error = document.createElement('p');
    error.setAttribute('role', 'status');
    preview.append(count, line);
    actions.append(mark, undo, cancel);
    element.append(instructions, actions, preview, error);
    return { element, mark, undo, cancel, count, line, error };
  }

  function createPanel() {
    const element = document.createElement('section');
    element.className = 'genius-lyrics-panel';
    element.setAttribute('aria-label', 'Genius lyrics');
    const body = document.createElement('div');
    body.className = 'genius-lyrics-body';
    const title = document.createElement('h2');
    const status = document.createElement('p');
    status.setAttribute('role', 'status');
    const actions = document.createElement('div');
    actions.className = 'genius-lyrics-actions';
    const source = document.createElement('a');
    source.textContent = 'Open Genius';
    source.target = '_blank';
    source.rel = 'noopener noreferrer';
    const toggle = actionButton('');
    const syncSong = actionButton('Sync this song');
    syncSong.dataset.primary = '';
    syncSong.hidden = true;
    const editor = createTimingEditor();
    const hint = document.createElement('p');
    hint.className = 'genius-lyrics-hint';
    hint.textContent = 'Select a timed line to jump to it.';
    hint.hidden = true;
    const text = document.createElement('div');
    text.className = 'genius-lyrics-text';
    text.dir = 'auto';
    actions.append(syncSong, source, toggle);
    body.append(title, status, actions, editor.element, hint, text);
    element.append(body);
    return { element, title, status, actions, source, toggle, syncSong, editor, hint, text };
  }

  function start() {
    if (!document.body) {
      setTimeout(start, 300);
      return;
    }

    const style = document.createElement('style');
    style.textContent = `
      .genius-lyrics-button { position: relative; display: grid; place-items: center; flex: none;
        width: 32px; height: 32px; padding: 0; border: 0; border-radius: 4px;
        background: transparent; color: rgba(var(--spice-rgb-text, 255, 255, 255), .7); cursor: pointer; }
      .genius-lyrics-button:hover, .genius-lyrics-button:focus-visible { color: var(--spice-text, #fff); }
      .genius-lyrics-button:focus-visible { outline: 2px solid currentColor; outline-offset: -2px; }
      .genius-lyrics-button[aria-pressed="true"] { color: var(--spice-button, #1ed760); }
      .genius-lyrics-button[aria-pressed="true"]:hover,
      .genius-lyrics-button[aria-pressed="true"]:focus-visible { color: var(--spice-button-active, #3be477); }
      .genius-lyrics-button[aria-pressed="true"]::after { content: ''; position: absolute; inset: auto 0 0;
        margin-inline: auto; width: 4px; height: 4px; border-radius: 50%; background: var(--spice-button, #1ed760); }
      .genius-lyrics-panel { --genius-current: var(--lyrics-color-active, #fff);
        --genius-upcoming: var(--lyrics-color-inactive, #d0d0d0);
        --genius-background: var(--lyrics-color-background, var(--genius-art-background, #333));
        --genius-control-fill: color-mix(in srgb, var(--genius-current) 12%, transparent);
        --genius-control-hover: color-mix(in srgb, var(--genius-current) 20%, transparent);
        position: relative; z-index: 1; width: 100%; min-height: 100%; container-type: inline-size;
        background: var(--genius-background); color: var(--genius-current); overflow-wrap: anywhere;
        font-family: var(--encore-body-font-stack, inherit); }
      .genius-lyrics-panel[data-view="spotify"] { min-height: 0; }
      .genius-lyrics-body { --genius-inset: clamp(24px, calc(23cqi - 64px), 64px); box-sizing: border-box;
        width: min(1024px, calc(100% - 2 * var(--genius-inset))); margin-inline: auto;
        padding-block: clamp(32px, 7cqi, 64px) 56px; }
      .genius-lyrics-panel[data-view="spotify"] .genius-lyrics-body { padding-block: 24px; }
      .genius-lyrics-panel h2 { font: inherit; font-size: var(--encore-text-size-base, 16px); font-weight: 700;
        line-height: 1.2; margin: 0 0 6px; }
      .genius-lyrics-panel [role="status"] { color: var(--genius-current); font-size: .875rem; margin: 0 0 12px; }
      .genius-lyrics-panel [hidden] { display: none; }
      .genius-lyrics-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; }
      .genius-lyrics-actions :is(a, button) { display: inline-flex; align-items: center; box-sizing: border-box;
        min-height: 32px; color: inherit; font: inherit; font-size: .875rem; font-weight: 700;
        padding: 6px 12px; border: 0; border-radius: 999px; background: var(--genius-control-fill);
        cursor: pointer; text-decoration: none; }
      .genius-lyrics-actions [data-primary] { background: var(--genius-current); color: var(--genius-background); }
      .genius-lyrics-actions button:disabled { opacity: .5; cursor: default; }
      @media (hover: hover) and (pointer: fine) {
        .genius-lyrics-actions :is(a, button):not(:disabled):hover { background: var(--genius-control-hover); }
        .genius-lyrics-actions [data-primary]:not(:disabled):hover { background: color-mix(in srgb, var(--genius-current) 90%, var(--genius-background)); }
      }
      .genius-lyrics-actions :focus-visible { outline: 2px solid var(--genius-current); outline-offset: 3px; }
      @container (max-width: 360px) {
        .genius-timing-editor .genius-lyrics-actions { display: grid; grid-template-columns: minmax(0, 1fr) auto auto; }
      }
      .genius-timing-editor { display: grid; gap: 16px; }
      .genius-timing-editor p, .genius-timing-editor [role="status"] { margin: 0; }
      .genius-timing-editor p:empty { display: none; }
      .genius-timing-line { font-size: clamp(18px, 3vw, 28px); line-height: 1.4; }
      .genius-timing-editor [aria-live] { display: grid; gap: 4px; }
      .genius-lyrics-hint { color: var(--genius-current); font-size: .8125rem; margin: 12px 0 0; }
      .genius-lyrics-text { white-space: pre-wrap; text-wrap: balance; font-family: var(--encore-title-font-stack, inherit);
        font-size: var(--encore-text-size-larger-2, 2rem); font-weight: 700; line-height: 1.18; margin: 32px 0 0; }
      @container (width > 800px) {
        .genius-lyrics-text { font-size: var(--encore-text-size-larger-3, 2.5rem); }
      }
      @container (width > 1600px) {
        .genius-lyrics-text { font-size: var(--encore-text-size-larger-4, 3rem); }
      }
      .genius-lyrics-text > :is(span, button) { display: block; margin: 0 0 .6em; }
      .genius-lyrics-text > [data-break] { min-height: .55em; margin: 0; }
      .genius-lyrics-text[data-synced] > :is(span, button) { color: var(--genius-upcoming); }
      .genius-lyrics-text > [data-part] { font: 600 .875rem var(--encore-body-font-stack, system-ui); }
      .genius-lyrics-text[data-synced] > :is(:has(~ [data-playhead]), [data-playhead]:not([aria-current])) { opacity: .64; }
      .genius-lyrics-text[data-synced] > button { width: 100%; padding: 0; border: 0; border-radius: 2px;
        background: transparent; font: inherit; white-space: inherit; overflow-wrap: inherit; text-wrap: inherit;
        text-align: start; cursor: pointer; }
      @media (hover: hover) and (pointer: fine) {
        .genius-lyrics-text[data-synced] > button:hover { color: var(--genius-current); opacity: 1; text-decoration: underline; }
      }
      .genius-lyrics-text[data-synced] > button:focus-visible { opacity: 1; outline: 2px solid var(--genius-current); outline-offset: 3px; }
      .genius-lyrics-text[data-synced] > [aria-current="true"] { color: var(--genius-current); }
      .genius-lyrics-panel[data-view="genius"] + .lyrics-lyrics-container { display: none !important; }
    `;
    document.head.append(style);

    let inlineOpen = standalone;
    let activeHistory;
    let activePlayer;

    function toggleLyrics() {
      const history = globalThis.Spicetify?.Platform?.History;
      if (inlineOpen || !history?.push) inlineOpen = !inlineOpen;
      else if (history.location?.pathname === route) history.goBack();
      else history.push(route);
      scheduleSync();
    }

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'genius-lyrics-button';
    button.title = 'Genius Lyrics';
    button.setAttribute('aria-label', button.title);
    button.innerHTML = `<svg aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16"
      fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round">
      <path d="M12.6 4a5.6 5.6 0 1 0 1 4H8.4" />
    </svg>`;
    button.addEventListener('click', toggleLyrics);
    document.addEventListener('click', (event) => {
      const mic = event.target.closest?.(nativeButton);
      if (!mic || mic.matches(':disabled, [aria-disabled="true"]')) return;
      if (!currentTrack(globalThis.Spicetify?.Player)) return;
      event.preventDefault();
      event.stopPropagation();
      toggleLyrics();
    }, true);

    const panel = createPanel();
    let state;
    let frame;
    let playbackScope;
    let nativeLyrics;
    let trackWidget;
    const paletteObserver = new MutationObserver(applyPalette);

    function applyPalette() {
      const style = nativeLyrics?.style;
      const background = style?.getPropertyValue('--lyrics-color-background').trim().toLowerCase();
      const native = background && background !== '#333333';
      for (const prop of ['--lyrics-color-background', '--lyrics-color-active', '--lyrics-color-inactive']) {
        const value = native && style.getPropertyValue(prop).trim();
        if (value && CSS.supports('color', value)) panel.element.style.setProperty(prop, value);
        else panel.element.style.removeProperty(prop);
      }
      if (state?.coverColor) {
        panel.element.style.setProperty('--genius-art-background', `color-mix(in srgb, ${state.coverColor} 34%, #161616)`);
      } else panel.element.style.removeProperty('--genius-art-background');
    }

    function watchPalette(container) {
      if (container === nativeLyrics) return;
      paletteObserver.disconnect();
      nativeLyrics = container;
      if (container) paletteObserver.observe(container, { attributes: true, attributeFilter: ['style'] });
      applyPalette();
    }

    async function loadCoverColor(requestState) {
      try {
        const colors = await globalThis.Spicetify?.colorExtractor?.(requestState.track.uri);
        if (requestState !== state || !colors) return;
        requestState.coverColor = [colors.PROMINENT, colors.DARK_VIBRANT, colors.VIBRANT]
          .find((color) => typeof color === 'string' && /^#[0-9a-f]{6}$/iu.test(color));
        applyPalette();
      } catch {
        return;
      }
    }

    function stopPlaybackSync() {
      playbackScope?.abort();
      playbackScope = undefined;
    }

    function renderLyrics(result, hidden) {
      stopPlaybackSync();
      panel.text.hidden = hidden;
      panel.hint.hidden = true;
      panel.text.toggleAttribute('data-synced', !!result?.timing);
      if (!result || hidden) {
        panel.text.replaceChildren();
        return;
      }

      const scope = result.timing && new AbortController();
      playbackScope = scope;
      const trackUri = state.track.uri;
      const positions = result.timing?.positions ?? [];
      const seekable = typeof globalThis.Spicetify?.Player?.seek === 'function';
      const times = new Map(positions.filter(({ line }) => line >= 0).map(({ line, start }) => [line, start]));
      const lines = result.text.split(/\r?\n/u).map((words, index) => {
        const time = times.get(index);
        const clickable = seekable && time !== undefined;
        const line = clickable ? actionButton(words) : document.createElement('span');
        if (clickable) {
          line.addEventListener('click', () => void seekLine(time, line), { signal: scope.signal });
        } else {
          line.textContent = words;
          const trimmed = words.trim();
          line.toggleAttribute('data-break', !trimmed);
          line.toggleAttribute('data-part', /^\[.*\]$/u.test(trimmed));
        }
        if (words.trim()) line.dir = 'auto';
        return line;
      });
      panel.text.replaceChildren(...lines);
      if (!scope) return;
      panel.hint.hidden = !seekable || !times.size;
      const player = globalThis.Spicetify?.Player;
      let followAfter = 0;
      let followTimer;
      let followPending = false;
      let active;
      let played;
      let cueIndex = -1;

      function followActive() {
        if (active && followPending && !document.hidden && performance.now() >= followAfter) {
          followPending = false;
          centreLyricLine(active);
        }
      }

      function update(position) {
        if (document.hidden || !panel.text.isConnected) return;
        if (position === null) return;
        const index = positions.findLastIndex(({ start }) => start <= position);
        if (index !== cueIndex) {
          cueIndex = index;
          let previous = index;
          while (previous >= 0 && positions[previous].line < 0) previous--;
          played?.removeAttribute('data-playhead');
          played = lines[positions[previous]?.line];
          played?.setAttribute('data-playhead', '');
          const next = lines[positions[index]?.line];
          if (active !== next) {
            active?.removeAttribute('aria-current');
            active = next;
            active?.setAttribute('aria-current', 'true');
            followPending = true;
          }
        }
        followActive();
      }

      function readProgress() {
        if (!document.hidden) update(playerNumber(globalThis.Spicetify?.Player, 'getProgress'));
      }

      async function seekLine(time, line) {
        const player = globalThis.Spicetify?.Player;
        if (currentTrack(player)?.uri !== trackUri) return;
        try {
          await player.seek(Math.ceil(time));
        } catch {
          if (!scope.signal.aborted) globalThis.Spicetify?.showNotification?.('Cannot jump to this line.', true);
          return;
        }
        if (scope.signal.aborted) return;
        clearTimeout(followTimer);
        followAfter = 0;
        followPending = active === line;
        readProgress();
      }

      function pauseFollow(event) {
        const main = panel.text.closest('.main-view-container');
        if (!main || event.target.closest?.('.main-view-container') !== main) return;
        followAfter = performance.now() + 4000;
        followPending = true;
        clearTimeout(followTimer);
        followTimer = setTimeout(() => {
          followAfter = 0;
          followActive();
        }, 4000);
      }

      const inputOptions = { passive: true, capture: true, signal: scope.signal };
      document.addEventListener('wheel', pauseFollow, inputOptions);
      document.addEventListener('touchmove', pauseFollow, inputOptions);
      document.addEventListener('pointerdown', (event) => {
        if (event.target.closest?.('.os-scrollbar')) pauseFollow(event);
      }, inputOptions);
      document.addEventListener('keydown', (event) => {
        if (/^(ArrowUp|ArrowDown|PageUp|PageDown|Home|End|Tab)$/u.test(event.key)) pauseFollow(event);
      }, inputOptions);
      for (const type of ['keydown', 'keyup']) {
        panel.text.addEventListener(type, (event) => {
          if (!event.target.matches?.('button') || (event.key !== ' ' && event.key !== 'Enter')) return;
          event.stopPropagation();
          if (event.repeat) event.preventDefault();
        }, { signal: scope.signal });
      }

      const events = player?.origin?._events;
      let timer;
      function onProgress(event) {
        if (Number.isFinite(event.data)) update(event.data);
        else readProgress();
      }
      if (typeof events?.addListener === 'function' && typeof events.removeListener === 'function' &&
        typeof player.addEventListener === 'function' && typeof player.removeEventListener === 'function') {
        player.addEventListener('onprogress', onProgress);
        events.addListener('update', readProgress);
        scope.signal.addEventListener('abort', () => {
          player.removeEventListener('onprogress', onProgress);
          events.removeListener('update', readProgress);
        }, { once: true });
      } else timer = setInterval(readProgress, 100);
      document.addEventListener('visibilitychange', readProgress, { signal: scope.signal });
      const initialFrame = requestAnimationFrame(readProgress);
      scope.signal.addEventListener('abort', () => {
        clearTimeout(followTimer);
        clearInterval(timer);
        cancelAnimationFrame(initialFrame);
      }, { once: true });
    }

    function renderEditor() {
      const { editor } = panel;
      const { rows, times } = state.draft;
      const next = rows[times.length];
      editor.count.textContent = next ? `Line ${times.length + 1} of ${rows.length}` : 'All lines marked.';
      editor.line.textContent = next?.words ?? '';
      editor.mark.textContent = next ? 'Mark line' : 'Retry save';
      editor.undo.disabled = times.length === 0;
      editor.error.textContent = '';
    }

    function render() {
      const { track, result, loading, error, useSpotify, draft } = state;
      const timing = result?.timing;
      panel.title.textContent = track.title;
      const status = loading ? 'Loading Genius lyrics...' : error || (!result ? 'No matching lyrics on Genius.' :
        useSpotify ? 'Spotify lyrics' : draft ? 'Set timing for the Genius lyrics.' :
          timing?.local ? (timing.partial ? 'Saved timestamps match only some lines.' : 'Genius lyrics. Timing saved on this device.') :
            timing?.audio ? (timing.partial ? 'Timestamps from the recording. Some lines have no reliable timing.' : 'Timestamps from the recording.') :
              timing ? `Genius lyrics. Timing from ${timing.source}.` :
                state.checkingTiming ? 'Genius lyrics. Checking for timestamps...' : result.timingStatus);
      panel.status.textContent = result?.mirror && !useSpotify ? `Mirror copy. Genius can have newer lyrics. ${status}` : status;
      panel.source.href = result?.url ?? `${genius}/search?${new URLSearchParams({ q: `${track.artist} ${track.title}` })}`;
      panel.actions.hidden = !!draft;
      panel.editor.element.hidden = !draft;
      panel.syncSong.hidden = !result || useSpotify || state.checkingTiming ||
        (result.timing && !result.timing.local) || !lyricRows(result.text).length;
      panel.syncSong.textContent = result?.timing?.local ? 'Redo timing' : 'Sync this song';
      renderLyrics(result, !result || useSpotify || !!draft);
      panel.element.dataset.view = result && !useSpotify ? 'genius' : 'spotify';
      panel.toggle.hidden = result ? standalone : !error;
      panel.toggle.textContent = result ? (useSpotify ? 'Use Genius lyrics' : 'Use Spotify lyrics') : 'Try again';
    }

    async function load(track) {
      state?.controller.abort();
      const controller = new AbortController();
      const requestState = { track, controller, useSpotify: false, loading: true };
      state = requestState;
      applyPalette();
      void loadCoverColor(requestState);
      render();

      try {
        const result = await getLyrics(track, controller.signal);
        if (state !== requestState) return;
        state.result = result;
        if (result) {
          state.loading = false;
          result.timing = savedTiming(track, result.text);
          state.checkingTiming = !result.timing;
          if (state.checkingTiming) {
            render();
            const timing = await getTiming(track, result.text, controller.signal);
            if (state !== requestState) return;
            Object.assign(result, timing);
            state.checkingTiming = false;
          }
        }
      } catch (error) {
        if (state !== requestState) return;
        state.checkingTiming = false;
        state.error = error.message;
      }
      state.loading = false;
      render();
    }

    panel.toggle.addEventListener('click', () => {
      if (!state.result) void load(state.track);
      else {
        state.useSpotify = !state.useSpotify;
        render();
      }
    });

    panel.syncSong.addEventListener('click', () => {
      state.draft = { rows: lyricRows(state.result.text), times: [] };
      render();
      renderEditor();
      panel.editor.mark.focus();
    });

    function closeEditor() {
      state.draft = undefined;
      render();
      panel.syncSong.focus();
    }

    panel.editor.cancel.addEventListener('click', closeEditor);
    panel.editor.undo.addEventListener('click', () => {
      state.draft.times.pop();
      renderEditor();
      panel.editor.mark.focus();
    });

    panel.editor.mark.addEventListener('click', () => {
      const { track, result, draft: { rows, times } } = state;
      const player = globalThis.Spicetify?.Player;
      if (currentTrack(player)?.uri !== track.uri) return;
      if (times.length < rows.length) {
        const time = playerNumber(player, 'getProgress');
        if (time === null || time < 0) {
          panel.editor.error.textContent = 'Playback time is unavailable.';
          return;
        }
        if (times.length && time <= times.at(-1)) {
          panel.editor.error.textContent = 'Play past the last mark or select Undo.';
          return;
        }
        times.push(time);
        renderEditor();
      }
      if (times.length < rows.length) return;

      try {
        localStorage.setItem(timingKey(track), JSON.stringify({ text: result.text, times }));
      } catch {
        panel.editor.error.textContent = 'Could not save the timing on this device.';
        return;
      }
      result.timing = localTiming(rows, times);
      closeEditor();
    });

    for (const type of ['keydown', 'keyup']) {
      panel.editor.mark.addEventListener(type, (event) => {
        if (event.key !== ' ' && event.key !== 'Enter') return;
        event.stopPropagation();
        if (event.repeat) event.preventDefault();
      });
    }

    function sync() {
      frame = undefined;
      const history = globalThis.Spicetify?.Platform?.History;
      const player = globalThis.Spicetify?.Player;
      if (history?.listen && activeHistory !== history) {
        activeHistory = history;
        history.listen(scheduleSync);
      }
      const playerChanged = player?.addEventListener && activePlayer !== player;
      if (playerChanged) {
        activePlayer?.removeEventListener?.('songchange', scheduleSync);
        activePlayer = player;
        player.addEventListener('songchange', scheduleSync);
      }
      const isLyrics = inlineOpen || history?.location?.pathname === route;
      const mic = document.querySelector(nativeButton);
      const controls = mic?.closest(playbar) ?? document.querySelector('.main-nowPlayingBar-extraControls') ??
        document.querySelector('.main-nowPlayingBar-right');
      if (controls && button.parentNode !== controls) {
        if (mic?.parentNode === controls) mic.after(button);
        else controls.prepend(button);
      }
      const pressed = String(isLyrics);
      if (button.getAttribute('aria-pressed') !== pressed) button.setAttribute('aria-pressed', pressed);

      const container = isLyrics && document.querySelector(nativeLyricsPanel);
      watchPalette(container || undefined);
      const content = isLyrics && (container?.parentNode ?? document.querySelector('.main-view-container__scroll-node-child'));
      const track = content ? currentTrack(player) : null;
      trackWidget = track?.widget;
      if (!content || !track) {
        state?.controller.abort();
        stopPlaybackSync();
        const hadTrack = !!state;
        state = undefined;
        if (hadTrack) {
          panel.text.replaceChildren();
          applyPalette();
        }
        if (!content) {
          panel.element.remove();
          return;
        }
        if (hadTrack || panel.status.textContent !== 'Play a song to see Genius lyrics.') {
          panel.title.textContent = 'Genius Lyrics';
          panel.status.textContent = 'Play a song to see Genius lyrics.';
          panel.source.hidden = true;
          panel.toggle.hidden = true;
          panel.syncSong.hidden = true;
          panel.editor.element.hidden = true;
          panel.hint.hidden = true;
          panel.text.hidden = true;
          panel.element.dataset.view = 'spotify';
        }
      }

      if (track && state?.track.uri !== track.uri) {
        panel.source.hidden = false;
        void load(track);
      } else if (playerChanged && playbackScope) renderLyrics(state.result, false);
      if (container && panel.element.nextElementSibling !== container) container.before(panel.element);
      else if (!container && panel.element.parentNode !== content) content.prepend(panel.element);
    }

    function scheduleSync() {
      frame ??= requestAnimationFrame(sync);
    }

    function syncMounts(changes) {
      const spicetify = globalThis.Spicetify;
      const history = spicetify?.Platform?.History;
      const player = spicetify?.Player;
      if ((!standalone && !button.isConnected) || (history?.listen && history !== activeHistory) ||
        (player?.addEventListener && player !== activePlayer)) {
        scheduleSync();
        return;
      }
      if (!inlineOpen && history?.location?.pathname !== route) return;
      if (!panel.element.isConnected || (nativeLyrics && panel.element.nextElementSibling !== nativeLyrics) ||
        (trackWidget && !trackWidget.isConnected)) {
        scheduleSync();
        return;
      }
      const watchWidget = !state || !!trackWidget || !activePlayer;
      if (nativeLyrics && !watchWidget) return;
      for (const { target, addedNodes } of changes) {
        if (!(target instanceof Element) || panel.element.contains(target)) continue;
        const changedWidget = watchWidget && target.closest(nowPlayingWidget);
        const addedAnchor = !changedWidget && addedNodes.length && [...addedNodes].some((node) => node instanceof Element &&
          ((!nativeLyrics && (node.matches(nativeLyricsPanel) || node.querySelector(nativeLyricsPanel))) ||
            (watchWidget && (node.matches(nowPlayingWidget) || node.querySelector(nowPlayingWidget)))));
        if (changedWidget || addedAnchor) {
          scheduleSync();
          return;
        }
      }
    }

    new MutationObserver(syncMounts).observe(document.body, {
      childList: true, subtree: true, attributes: true, attributeFilter: ['href'],
    });
    sync();
  }

  start();
})();
