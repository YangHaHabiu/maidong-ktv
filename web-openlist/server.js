'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { Library, publicSong, readJson, writeJson } = require('./library');
const { Playback } = require('./playback');

let port = Number(process.env.PORT || 8090);
const dataDir = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const publicDir = path.join(__dirname, 'public');
fs.mkdirSync(dataDir, { recursive: true });

const sessions = new Map();
const attempts = new Map();
const sessionMs = 12 * 60 * 60 * 1000;
const cookiePolicy = 'Path=/; HttpOnly; SameSite=Strict' + (process.env.SECURE_COOKIE === '1' ? '; Secure' : '');

const library = new Library(dataDir);
const stateFile = path.join(dataDir, 'room.json');
const roomsFile = path.join(dataDir, 'rooms.json');
const blankRoom = () => ({ source: library.config?.source || '', queue: [], history: [], favorites: [], volume: 0.8 });
const defaultRoomId = 'default';

class Room {
  constructor(id, name, saved, automatic = false, lastUsed = Date.now()) {
    this.id = id;
    this.name = name;
    this.automatic = automatic;
    this.lastUsed = lastUsed;
    this.invite = null;
    this.data = saved?.source === (library.config?.source || '') ? saved : blankRoom();
    this.playback = new Playback(library, port, id);
    this.television = { id: '', lastSeen: 0 };
    this.resetPlayer();
  }

  info() {
    return { id: this.id, name: this.name };
  }

  save() {
    if (this.id === defaultRoomId) writeJson(stateFile, this.data);
    else saveNamedRooms();
  }

  activeTv() {
    return Date.now() - this.television.lastSeen < 12000;
  }

  releasePlayer() {
    this.television = { id: '', lastSeen: 0 };
    this.playback.stop();
  }

  resetPlayer() {
    this.control = { paused: false, replay: 0, track: 0 };
    this.playback.stop();
  }

  complete(played) {
    const item = this.data.queue.shift();
    if (item && played) {
      this.data.history = [{ ...item, playedAt: new Date().toISOString() }, ...this.data.history].slice(0, 100);
    }
    this.resetPlayer();
    this.save();
  }
}

const defaultRoom = new Room(defaultRoomId, '默认房间', readJson(stateFile, null));
const rooms = new Map([[defaultRoomId, defaultRoom]]);
for (const { id, name, data, automatic, lastUsed } of readJson(roomsFile, [])) {
  rooms.set(id, new Room(id, name, data, automatic, lastUsed));
}

function saveNamedRooms(excluded = new Set()) {
  writeJson(roomsFile, [...rooms.values()].filter(room => room !== defaultRoom && !excluded.has(room.id))
    .map(room => ({ ...room.info(), data: room.data, automatic: room.automatic, lastUsed: room.lastUsed })));
}

setInterval(() => {
  const expired = new Set();
  for (const [id, room] of rooms) {
    if (room.television.id && !room.activeTv()) room.releasePlayer();
    const { queue, history, favorites, volume } = room.data;
    if (room.automatic && Date.now() - room.lastUsed > 86400000 &&
        !queue.length && !history.length && !favorites.length && volume === 0.8) expired.add(id);
  }
  if (expired.size) {
    try {
      saveNamedRooms(expired);
      for (const id of expired) rooms.delete(id);
    } catch (error) {
      console.error('无法清理闲置点歌空间', error.message);
    }
  }
}, 12000).unref();

const guestRoutes = new Set([
  'GET /api/state', 'GET /api/songs', 'POST /api/queue', 'POST /api/queue/edit',
  'POST /api/favorites', 'POST /api/player/action',
]);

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
  return Boolean(library.config && session?.expiry > Date.now() && session.scope === sessionScope()
    && (!session.connection || library.supportsServer(session.connection.server)));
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
  let connection;
  try {
    connection = await validate();
  } catch (error) {
    return json(res, 400, { error: error.message });
  }
  attempts.delete(address);
  return startSession(req, res, { ok: true }, connection);
}

function startSession(req, res, payload, connection) {
  const now = Date.now();
  const scope = sessionScope();
  for (const [id, session] of sessions) {
    if (session.expiry <= now || session.scope !== scope ||
        (session.connection && !library.supportsServer(session.connection.server))) sessions.delete(id);
  }
  sessions.delete(sessionId(req));
  const id = randomBytes(32).toString('hex');
  sessions.set(id, { expiry: now + sessionMs, scope, connection });
  return json(res, 200, payload, { 'Set-Cookie': 'ktv_session=' + id + '; Max-Age=43200; ' + cookiePolicy });
}

function state(room, connection, guest) {
  const settings = library.settings();
  const { queue, history, favorites, volume } = room.data;
  return { room: room.info(), queue, history, favorites, volume,
    ...room.control, tracks: room.playback.job?.tracks || 1, tv: room.activeTv(),
    library: guest ? { connected: settings.connected, count: settings.count, scannedAt: settings.scannedAt,
      scan: { running: settings.scan.running } }
      : { ...settings, connectedServer: connection?.server || settings.server } };
}

async function configureLibrary(input) {
  if (await library.configure(input)) {
    for (const room of rooms.values()) {
      room.data = blankRoom();
      room.invite = null;
      room.resetPlayer();
    }
    defaultRoom.save();
    if (rooms.size > 1) saveNamedRooms();
  }
}

function playerAction(room, input) {
  const { control } = room;
  switch (input.action) {
    case 'pause': control.paused = true; break;
    case 'resume': control.paused = false; break;
    case 'replay': control.replay++; control.paused = false; break;
    case 'track': control.track = input.track === 1 ? 1 : 0; break;
    case 'next': if (room.data.queue.length) room.complete(false); break;
    case 'volume':
      if (typeof input.volume !== 'number' || !Number.isFinite(input.volume)) throw new Error('音量无效');
      room.data.volume = Math.min(1, Math.max(0, input.volume));
      room.save();
      break;
    default: throw new Error('未知播放操作');
  }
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
  const requestedRoom = rooms.get(url.searchParams.get('room') || defaultRoomId);
  const invitation = req.headers['x-ktv-invite'];
  const guest = invitation !== undefined;
  if (guest) {
    if (!url.searchParams.has('room') || !requestedRoom?.invite ||
        requestedRoom.invite.token !== invitation || requestedRoom.invite.expires <= Date.now() ||
        requestedRoom.invite.scope !== sessionScope()) {
      return json(res, 403, { error: '扫码链接已失效，请重新扫描电视里的二维码' });
    }
    if (!guestRoutes.has(method + ' ' + p)) return json(res, 403, { error: '扫码仅可在本空间点歌和遥控' });
  } else if (!isSignedIn(req)) {
    return json(res, 401, { error: '请先用 OpenList 凭据登录' });
  }
  const connection = guest ? undefined : sessions.get(sessionId(req)).connection;
  if (method === 'POST' && p === '/api/logout') {
    sessions.delete(sessionId(req));
    return json(res, 200, { ok: true }, { 'Set-Cookie': 'ktv_session=; Max-Age=0; ' + cookiePolicy });
  }
  if (method === 'POST' && p === '/api/rooms') {
    await body(req);
    const room = new Room(randomUUID(), '点歌空间', null, true);
    rooms.set(room.id, room);
    try { room.save(); }
    catch (error) { rooms.delete(room.id); throw error; }
    return json(res, 201, room.info());
  }
  if (!requestedRoom) return json(res, 404, { error: '点歌空间已失效，请重新扫码或开启自己的点歌空间' });
  const room = requestedRoom;
  room.lastUsed = Date.now();
  if (method === 'GET' && p === '/api/state') return json(res, 200, state(room, connection, guest));
  if (method === 'POST' && p === '/api/rooms/invite') {
    await body(req);
    const now = Date.now();
    const scope = sessionScope();
    if (!room.invite || room.invite.expires <= now || room.invite.scope !== scope) {
      room.invite = { token: randomBytes(24).toString('base64url'), scope };
    }
    room.invite.expires = now + sessionMs;
    return json(res, 200, { token: room.invite.token });
  }
  if (method === 'GET' && p === '/api/songs') {
    const page = Math.max(1, Math.min(5000, Number.parseInt(url.searchParams.get('page'), 10) || 1));
    const filter = url.searchParams.get('filter') === 'favorites' ? new Set(room.data.favorites) : null;
    const query = (url.searchParams.get('q') || '').slice(0, 100);
    return json(res, 200, library.search(query, page, filter, url.searchParams.get('field')));
  }
  if (method === 'POST' && p === '/api/settings') {
    const scope = sessionScope();
    await configureLibrary(await body(req));
    if (scope !== sessionScope() || (connection && !library.supportsServer(connection.server))) {
      return startSession(req, res, library.settings());
    }
    return json(res, 200, library.settings());
  }
  if (method === 'POST' && p === '/api/scan') {
    library.startScan(connection);
    return json(res, 202, library.settings());
  }
  if (method === 'POST' && p === '/api/queue') {
    const song = library.songs.get((await body(req)).songId);
    const { queue } = room.data;
    if (!song) return json(res, 404, { error: '该歌曲已不在曲库' });
    if (queue.some(item => item.song.id === song.id)) return json(res, 409, { error: '该歌曲已在队列' });
    if (queue.length >= 200) return json(res, 409, { error: '点歌队列已满' });
    queue.push({ id: randomUUID(), song: publicSong(song) });
    room.save();
    return json(res, 201, { ok: true });
  }
  if (method === 'POST' && p === '/api/queue/edit') {
    const { id, action } = await body(req);
    const { queue } = room.data;
    const index = queue.findIndex(item => item.id === id);
    if (index <= 0) return json(res, 409, { error: '当前歌曲或已移除歌曲不能调整' });
    if (!['remove', 'next'].includes(action)) throw new Error('未知队列操作');
    const [item] = queue.splice(index, 1);
    if (action === 'next') queue.splice(1, 0, item);
    room.save();
    return json(res, 200, { ok: true });
  }
  if (method === 'POST' && p === '/api/favorites') {
    const { songId } = await body(req);
    if (!library.songs.has(songId)) return json(res, 404, { error: '该歌曲已不在曲库' });
    const { favorites } = room.data;
    room.data.favorites = favorites.includes(songId) ? favorites.filter(id => id !== songId) : [...favorites, songId];
    room.save();
    return json(res, 200, { favorites: room.data.favorites });
  }
  if (method === 'POST' && p === '/api/player/action') {
    playerAction(room, await body(req));
    return json(res, 200, { ok: true });
  }
  if (method === 'POST' && p === '/api/player/tick') {
    const { playerId } = await body(req);
    if (!/^[a-f0-9]{32}$/.test(playerId || '')) throw new Error('播放器标识无效');
    if (room.activeTv() && room.television.id !== playerId) return json(res, 200, { owner: false });
    room.television = { id: playerId, lastSeen: Date.now() };
    const entry = room.data.queue[0];
    const song = entry && library.songs.get(entry.song.id);
    if (entry && !song) {
      room.complete(false);
      return json(res, 200, { owner: true });
    }
    return json(res, 200, { owner: true, entry: entry?.id,
      media: song ? room.playback.prepare(entry.id, song, connection) : null });
  }
  if (method === 'POST' && p === '/api/player/ended') {
    const { playerId, entry } = await body(req);
    if (room.activeTv() && room.television.id === playerId && room.data.queue[0]?.id === entry) room.complete(true);
    return json(res, 200, { ok: true });
  }
  if (method === 'POST' && p === '/api/player/release') {
    const { playerId } = await body(req);
    if (room.television.id && room.television.id === playerId) room.releasePlayer();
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
  ['/qrcode.js', path.join(publicDir, 'qrcode.js')],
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
    const internal = /^\/internal\/media\/(default|[a-f0-9-]+)\/([a-f0-9-]+)$/.exec(url.pathname);
    if (internal) {
      const room = rooms.get(internal[1]);
      return room ? await room.playback.serveInput(req, res, internal[2]) : res.writeHead(404).end();
    }
    const media = /^\/media\/(default|[a-f0-9-]+)\/([a-f0-9-]+)\/([a-z0-9.]+)$/.exec(url.pathname);
    if (media) {
      if (!isSignedIn(req)) return res.writeHead(401).end();
      return fileResponse(req, res, rooms.get(media[1])?.playback.file(media[2], media[3]));
    }
    return fileResponse(req, res, ASSETS.get(url.pathname));
  } catch (error) {
    if (res.destroyed) return;
    if (res.headersSent) res.destroy();
    else json(res, 400, { error: error instanceof SyntaxError ? '请求格式无效' : error.message });
  }
});
server.listen(port, '0.0.0.0', () => {
  port = server.address().port;
  for (const room of rooms.values()) room.playback.port = port;
  console.log('麦动 KTV Web 监听端口 ' + port);
});
process.on('SIGTERM', () => {
  for (const room of rooms.values()) room.releasePlayer();
  server.close();
});
