import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';

const host = '127.0.0.1';
const standalone = process.argv.includes('--standalone');
const port = standalone ? 48762 : 48761;
const base = `http://${host}:${port}`;
const spotifyOrigin = 'https://xpui.app.spotify.com';
const mirror = 'https://dumb.artemislena.eu';
const maxBytes = 2 * 1024 * 1024;
const playbackKey = standalone && randomBytes(24).toString('hex');
const assets = new Map([
  ['/', ['standalone.html', 'text/html']],
  ['/standalone.js', ['standalone.js', 'text/javascript']],
  ['/genius-lyrics.js', ['genius-lyrics.js', 'text/javascript']],
]);
let playback;
if (standalone) {
  if (process.platform !== 'win32') {
    console.error('Standalone mode requires Windows.');
    process.exit(1);
  }
  const { createPlaybackBridge } = await import('./windows-playback.mjs');
  playback = await createPlaybackBridge();
}

function upstreamUrl(url) {
  if (url?.pathname === '/search') {
    const query = url.searchParams.get('q')?.trim();
    if (query && query.length <= 300) return `${mirror}/search?${new URLSearchParams({ q: query })}`;
  }
  if (url?.pathname === '/song') {
    const path = url.searchParams.get('path');
    if (path && path.length <= 300 && /^\/[\p{Letter}\p{Number}._~%'-]+-lyrics$/u.test(path) &&
      !/%(?:2f|5c|00)/iu.test(path)) return `${mirror}${path}`;
  }
  return null;
}

async function readPage(url, signal) {
  const upstream = await fetch(url, {
    signal, redirect: 'error', headers: { Accept: 'text/html' },
  });
  if (!upstream.ok || !upstream.headers.get('content-type')?.startsWith('text/html')) {
    throw new Error('Unexpected response from the mirror.');
  }
  let bytes = 0;
  const chunks = [];
  for await (const chunk of Readable.fromWeb(upstream.body)) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw new Error('The mirror response is too large.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function serveTiming(url, response) {
  const id = url.searchParams.get('id');
  if (!id || !/^[A-Za-z0-9]{22}$/u.test(id)) {
    response.writeHead(400).end('Invalid Spotify track ID.');
    return;
  }
  try {
    const file = await readFile(new URL(`timing/${id}.json`, import.meta.url));
    if (file.length > 64 * 1024) throw new Error('Timing file is too large.');
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(file);
  } catch (error) {
    response.writeHead(error?.code === 'ENOENT' ? 404 : 500).end('Timing file is unavailable.');
  }
}

async function serveStandalone(request, response, url) {
  const asset = assets.get(url.pathname);
  if (asset && request.method === 'GET') {
    const [file, type] = asset;
    response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self' https://lrclib.net; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    try {
      const body = await readFile(new URL(file, import.meta.url));
      response.writeHead(200, { 'Content-Type': `${type}; charset=utf-8` }).end(body);
    } catch {
      response.writeHead(500).end('A standalone file is missing.');
    }
    return true;
  }
  if (request.headers['sec-fetch-site'] !== 'same-origin' ||
    (request.headers.origin && request.headers.origin !== base)) {
    response.writeHead(403).end('Open the standalone lyrics page to use this relay.');
    return true;
  }
  const seeking = url.pathname === '/seek';
  if (!seeking && url.pathname !== '/playback') return false;
  if (request.headers['x-playback-key'] !== playbackKey) {
    response.writeHead(403).end('Open the link shown in the relay terminal.');
    return true;
  }
  if (request.method !== (seeking ? 'POST' : 'GET')) {
    response.writeHead(405).end('Method not allowed.');
    return true;
  }
  const key = url.searchParams.get('track');
  const position = Number(url.searchParams.get('position'));
  if (seeking && (request.headers.origin !== base || !key || key.length > 2048 ||
    !url.searchParams.has('position') || !Number.isSafeInteger(position) || position < 0 || position > 86_400_000)) {
    response.writeHead(400).end('Invalid playback position.');
    return true;
  }
  try {
    const result = await playback(seeking ? 'seek' : 'state', position, key);
    if (seeking) response.writeHead(result.seeked ? 204 : 409).end();
    else response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result.state));
  } catch {
    response.writeHead(503).end('Windows media controls are unavailable.');
  }
  return true;
}

const server = createServer(async (request, response) => {
  response.setHeader('Content-Type', 'text/plain; charset=utf-8');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('Vary', 'Origin');
  let url;
  try { url = new URL(request.url, base); } catch { url = null; }
  if (request.headers.host !== `${host}:${port}` || url?.origin !== base) {
    response.writeHead(403).end('This relay is only available on the local device.');
    return;
  }
  if (!standalone && request.headers.origin !== spotifyOrigin) {
    response.writeHead(403).end('This relay only accepts requests from Spotify desktop.');
    return;
  }

  if (standalone && await serveStandalone(request, response, url)) return;
  if (!standalone) response.setHeader('Access-Control-Allow-Origin', spotifyOrigin);
  if (!standalone && request.method === 'OPTIONS' && request.headers['access-control-request-method'] === 'GET') {
    response.setHeader('Access-Control-Allow-Methods', 'GET');
    if (request.headers['access-control-request-private-network'] === 'true') {
      response.setHeader('Access-Control-Allow-Private-Network', 'true');
    }
    response.writeHead(204).end();
    return;
  }
  if (request.method !== 'GET') {
    response.writeHead(405, { Allow: 'GET, OPTIONS' }).end('Method not allowed.');
    return;
  }

  if (!standalone && url.pathname === '/timing') {
    await serveTiming(url, response);
    return;
  }
  const target = upstreamUrl(url);
  if (!target) {
    response.writeHead(400).end('Invalid search or song path.');
    return;
  }

  const controller = new AbortController();
  response.once('close', () => controller.abort());
  try {
    const html = await readPage(target, AbortSignal.any([controller.signal, AbortSignal.timeout(9000)]));
    if (!response.destroyed) response.writeHead(200).end(html);
  } catch {
    if (!response.destroyed) response.writeHead(502).end('Cannot read the Genius mirror.');
  }
});

server.on('error', (error) => {
  console.error(`Cannot start the Genius lyrics relay: ${error.message}`);
  process.exitCode = 1;
});
server.listen(port, host, () => console.log(standalone ? `Open the lyrics page: ${base}/#${playbackKey}` : `Genius lyrics relay: ${base}`));
