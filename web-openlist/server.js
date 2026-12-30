'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { Library, publicSong, readJson, writeJson } = require('./library');
const { Playback } = require('./playback');

const port = Number(process.env.PORT || 8090);
const dataDir = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const publicDir = path.join(__dirname, 'public');
fs.mkdirSync(dataDir, { recursive: true });

const sessions = new Map();
const attempts = new Map();
const sessionMs = 12 * 60 * 60 * 1000;
const cookiePolicy = 'Path=/; HttpOnly; SameSite=Strict' + (process.env.SECURE_COOKIE === '1' ? '; Secure' : '');

const library = new Library(dataDir);
const playback = new Playback(library, port);
const stateFile = path.join(dataDir, 'room.json');
let room = readJson(stateFile, {});
const blankRoom = () => ({ source: library.config?.source || '', queue: [], history: [], favorites: [], volume: 0.8 });
if (room.source !== (library.config?.source || '')) room = blankRoom();
let control = { paused: false, replay: 0, track: 0 };
let television = { id: '', lastSeen: 0 };
const save = () => writeJson(stateFile, room);
const current = () => room.queue[0];
const activeTv = () => Date.now() - television.lastSeen < 12000;

function json(res, status, data, extra = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra });
  res.end(JSON.stringify(data));
}

async function body(req) {
  if (!String(req.headers['content-type'] || '').startsWith('application/json')) throw new Error('请求类型无效');
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 16384) throw new Error('请求内容过长');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString() || '{}');
}

function sessionId(req) {
  return /(?:^|;\s*)ktv_session=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie || '')?.[1] || '';
}

function sessionScope() {
  const { source, password } = library.config;
  return createHash('sha256').update(JSON.stringify([source, password])).digest('hex');
}

function isSignedIn(req) {
  const session = sessions.get(sessionId(req));
  return Boolean(library.config && session?.expiry > Date.now() && session.scope === sessionScope());
}

function mayWrite(req) {
  const origin = req.headers.origin;
  try { return !origin || new URL(origin).host === req.headers.host; }
  catch { return false; }
}

async function openSession(req, res, validate) {
  const now = Date.now();
  const address = req.socket.remoteAddress;
  for (const [key, value] of attempts) if (value.until <= now) attempts.delete(key);
  const attempt = attempts.get(address) || { count: 0, until: now + 60000 };
  if (attempt.count >= 10) {
    return json(res, 429, { error: '尝试次数过多，请一分钟后重试' });
  }
  attempts.set(address, { ...attempt, count: attempt.count + 1 });
  try {
    await validate();
  } catch (error) {
    return json(res, 400, { error: error.message });
  }
  attempts.delete(address);
  return startSession(req, res);
}

function startSession(req, res, payload = { ok: true }) {
  const now = Date.now();
  const scope = sessionScope();
  for (const [id, session] of sessions) {
    if (session.expiry <= now || session.scope !== scope) sessions.delete(id);
  }
  sessions.delete(sessionId(req));
  const id = randomBytes(32).toString('hex');
  sessions.set(id, { expiry: now + sessionMs, scope });
  return json(res, 200, payload, { 'Set-Cookie': 'ktv_session=' + id + '; Max-Age=43200; ' + cookiePolicy });
}

function state() {
  return { queue: room.queue, history: room.history, favorites: room.favorites, volume: room.volume,
    ...control, tracks: playback.job?.tracks || 1, tv: activeTv(), library: library.settings() };
}

function resetPlayer() {
  control = { paused: false, replay: 0, track: 0 };
  playback.stop();
}

async function configureLibrary(input) {
  if (await library.configure(input)) {
    room = blankRoom();
    resetPlayer();
    save();
  }
}

function complete(played) {
  const item = room.queue.shift();
  if (item && played) room.history = [{ ...item, playedAt: new Date().toISOString() }, ...room.history].slice(0, 100);
  resetPlayer();
  save();
}

function playerAction(input) {
  switch (input.action) {
    case 'pause': control.paused = true; break;
    case 'resume': control.paused = false; break;
    case 'replay': control.replay++; control.paused = false; break;
    case 'track': control.track = input.track === 1 ? 1 : 0; break;
    case 'next': if (current()) complete(false); break;
    case 'volume':
      if (typeof input.volume !== 'number' || !Number.isFinite(input.volume)) throw new Error('音量无效');
      room.volume = Math.min(1, Math.max(0, input.volume));
      save();
      break;
    default: throw new Error('未知播放操作');
  }
}

function songFromQueue() {
  if (!current()) return null;
  return library.songs.get(current().song.id);
}

async function api(req, res, url) {
  const p = url.pathname;
  const method = req.method;
  if (method !== 'GET' && !mayWrite(req)) return json(res, 403, { error: '请求来源不匹配' });
  if (method === 'GET' && p === '/api/setup') return json(res, 200, {
    configured: Boolean(library.config),
    requiresAccount: Boolean(library.config?.username),
    requiresDirectoryPassword: Boolean(library.config?.password),
  });
  if (method === 'POST' && p === '/api/setup') {
    if (library.config) return json(res, 409, { error: '网盘已配置，请刷新网页后登录' });
    const input = await body(req);
    if (library.config) return json(res, 409, { error: '网盘已配置，请刷新网页后登录' });
    return openSession(req, res, async () => {
      await configureLibrary(input);
      library.startScan();
    });
  }
  if (method === 'POST' && p === '/api/login') {
    if (!library.config) return json(res, 409, { error: '请先连接 OpenList 网盘' });
    const input = await body(req);
    return openSession(req, res, () => library.authenticate(input));
  }
  if (!isSignedIn(req)) return json(res, 401, { error: '请先用 OpenList 凭据登录' });
  if (method === 'POST' && p === '/api/logout') {
    sessions.delete(sessionId(req));
    return json(res, 200, { ok: true }, { 'Set-Cookie': 'ktv_session=; Max-Age=0; ' + cookiePolicy });
  }
  if (method === 'GET' && p === '/api/state') return json(res, 200, state());
  if (method === 'GET' && p === '/api/songs') {
    const page = Math.max(1, Math.min(5000, Number.parseInt(url.searchParams.get('page'), 10) || 1));
    const filter = url.searchParams.get('filter') === 'favorites' ? new Set(room.favorites) : null;
    const query = (url.searchParams.get('q') || '').slice(0, 100);
    return json(res, 200, library.search(query, page, filter, url.searchParams.get('field')));
  }
  if (method === 'POST' && p === '/api/settings') {
    const scope = sessionScope();
    await configureLibrary(await body(req));
    if (scope !== sessionScope()) return startSession(req, res, library.settings());
    return json(res, 200, library.settings());
  }
  if (method === 'POST' && p === '/api/scan') {
    library.startScan();
    return json(res, 202, library.settings());
  }
  if (method === 'POST' && p === '/api/queue') {
    const song = library.songs.get((await body(req)).songId);
    if (!song) return json(res, 404, { error: '该歌曲已不在曲库' });
    if (room.queue.some(item => item.song.id === song.id)) return json(res, 409, { error: '该歌曲已在队列' });
    if (room.queue.length >= 200) return json(res, 409, { error: '点歌队列已满' });
    room.queue.push({ id: randomUUID(), song: publicSong(song) });
    save();
    return json(res, 201, { ok: true });
  }
  if (method === 'POST' && p === '/api/queue/edit') {
    const { id, action } = await body(req);
    const index = room.queue.findIndex(item => item.id === id);
    if (index <= 0) return json(res, 409, { error: '当前歌曲或已移除歌曲不能调整' });
    if (!['remove', 'next'].includes(action)) throw new Error('未知队列操作');
    const [item] = room.queue.splice(index, 1);
    if (action === 'next') room.queue.splice(1, 0, item);
    save();
    return json(res, 200, { ok: true });
  }
  if (method === 'POST' && p === '/api/favorites') {
    const { songId } = await body(req);
    if (!library.songs.has(songId)) return json(res, 404, { error: '该歌曲已不在曲库' });
    if (room.favorites.includes(songId)) room.favorites = room.favorites.filter(id => id !== songId);
    else room.favorites.push(songId);
    save();
    return json(res, 200, { favorites: room.favorites });
  }
  if (method === 'POST' && p === '/api/player/action') {
    playerAction(await body(req));
    return json(res, 200, { ok: true });
  }
  if (method === 'POST' && p === '/api/player/tick') {
    const { playerId } = await body(req);
    if (!/^[a-f0-9]{32}$/.test(playerId || '')) throw new Error('播放器标识无效');
    if (activeTv() && television.id !== playerId) return json(res, 200, { owner: false });
    television = { id: playerId, lastSeen: Date.now() };
    if (current() && !songFromQueue()) {
      complete(false);
      return json(res, 200, { owner: true });
    }
    return json(res, 200, { owner: true, entry: current()?.id,
      media: current() ? playback.prepare(current().id, songFromQueue()) : null });
  }
  if (method === 'POST' && p === '/api/player/ended') {
    const { playerId, entry } = await body(req);
    if (television.id === playerId && current()?.id === entry) complete(true);
    return json(res, 200, { ok: true });
  }
  return json(res, 404, { error: '接口不存在' });
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.m3u8': 'application/vnd.apple.mpegurl', '.ts': 'video/mp2t' };
const ASSETS = new Map([
  ['/', path.join(publicDir, 'index.html')], ['/tv', path.join(publicDir, 'index.html')],
  ['/tv/', path.join(publicDir, 'index.html')],
  ['/m', path.join(publicDir, 'index.html')], ['/m/', path.join(publicDir, 'index.html')],
  ['/settings', path.join(publicDir, 'index.html')],
  ['/app.js', path.join(publicDir, 'app.js')], ['/style.css', path.join(publicDir, 'style.css')],
  ['/hls.js', path.join(publicDir, 'hls.min.js')],
]);

function fileResponse(req, res, file) {
  if (!file) return res.writeHead(404).end();
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile()) return res.writeHead(404).end();
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)], 'Content-Length': stat.size, 'Cache-Control': 'no-store' });
  if (req.method === 'HEAD') return res.end();
  const stream = fs.createReadStream(file);
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'self'; media-src 'self' blob:; worker-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'");
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/health') return json(res, 200, { ok: true });
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (!['GET', 'HEAD'].includes(req.method)) return res.writeHead(405).end();
    const internal = /^\/internal\/media\/([a-f0-9-]+)$/.exec(url.pathname);
    if (internal) return await playback.serveInput(req, res, internal[1]);
    const media = /^\/media\/([a-f0-9-]+)\/([a-z0-9.]+)$/.exec(url.pathname);
    if (media) {
      if (!isSignedIn(req)) return res.writeHead(401).end();
      return fileResponse(req, res, playback.file(media[1], media[2]));
    }
    return fileResponse(req, res, ASSETS.get(url.pathname));
  } catch (error) {
    if (res.destroyed) return;
    if (res.headersSent) res.destroy();
    else json(res, 400, { error: error instanceof SyntaxError ? '请求格式无效' : error.message });
  }
});
server.listen(port, '0.0.0.0', () => {
  playback.port = server.address().port;
  console.log('麦动 KTV Web 监听端口 ' + playback.port);
});
process.on('SIGTERM', () => { playback.stop(); server.close(); });
