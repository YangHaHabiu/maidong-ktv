'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, timingSafeEqual } = require('node:crypto');
const pinyin = require('./pinyin_chars.json');

const MEDIA = new Set(['mp4', 'mkv', 'avi', 'mpg', 'mpeg', 'ts', 'm2ts', 'mov', 'webm', 'mp3', 'flac', 'wav', 'm4a', 'aac', 'ogg']);
const PAGE_SIZE = 100;

function hash(value) {
  return createHash('sha256').update(value).digest('hex');
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

function writeJson(file, value) {
  const temp = file + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(temp, file);
}

function serviceAddress(value) {
  let address;
  try { address = new URL(value); } catch { throw new Error('请输入有效的 OpenList 服务地址'); }
  if (!['http:', 'https:'].includes(address.protocol) ||
      address.username || address.password || address.search || address.hash) {
    throw new Error('OpenList 地址须为 HTTP 或 HTTPS，且不能包含账号、密码或查询参数');
  }
  return address.href.replace(/\/+$/, '');
}

function folderPath(value) {
  const parts = value.trim().split('/').filter(Boolean);
  if (parts.some(part => part === '.' || part === '..' || /[\\\u0000]/.test(part))) {
    throw new Error('歌曲目录包含无效路径');
  }
  return '/' + parts.join('/');
}

function childPath(parent, name) {
  if (typeof name !== 'string' || !name || name === '.' || name === '..' || /[\/\\\u0000]/.test(name)) {
    throw new Error('OpenList 返回了无效文件名');
  }
  return parent.replace(/\/$/, '') + '/' + name;
}

async function openListRequest(server, route, body, token = '') {
  let response;
  try {
    response = await fetch(server + '/api/' + route, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: token } : {}) },
      body: JSON.stringify(body),
      redirect: 'manual',
      signal: AbortSignal.timeout(20000),
    });
  } catch {
    throw new Error('无法连接 OpenList，请检查服务地址和网络');
  }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    throw new Error('OpenList 地址发生跳转，请填写最终地址');
  }
  let payload;
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 4 * 1024 * 1024) throw new Error('response too large');
      chunks.push(chunk);
    }
    payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('OpenList 返回了无法读取的响应');
  }
  if (response.ok && payload?.code === 200 && payload.data) return payload.data;
  if (route.startsWith('auth/')) throw new Error('OpenList 登录失败，请检查账号、密码和账号状态');
  if (route === 'fs/list' && body.refresh && (response.status === 403 || payload?.code === 403)) {
    // OpenList requires write permission to force a refresh, even when listing is allowed.
    return openListRequest(server, route, { ...body, refresh: false }, token);
  }
  if ([401, 403].includes(response.status) || [401, 403].includes(payload?.code)) {
    throw new Error('OpenList 拒绝访问，请检查登录状态、目录密码和读取权限');
  }
  throw new Error('OpenList 操作失败，请检查歌曲目录和挂载状态');
}

async function accountToken(server, username, password) {
  const data = await openListRequest(server, 'auth/login/hash', {
    username, password: hash(password + '-https://github.com/alist-org/alist'),
  });
  if (typeof data.token !== 'string' || !data.token) throw new Error('OpenList 未返回登录令牌');
  return data.token;
}

function checkDirectory({ server, root, password, token }) {
  return openListRequest(server, 'fs/list', { path: root, password, page: 1, per_page: 1 }, token);
}

function fromFile(entry, filePath) {
  const ext = path.posix.extname(entry.name).slice(1).toLowerCase();
  const name = path.posix.parse(entry.name).name.replace(/\s+/g, ' ').trim().replace(/^\d+[.、_\- ]+/, '');
  let title = name || '未命名歌曲';
  let singer = '未知歌手';
  for (const separator of [' - ', '-', '_', '－', '—', '–']) {
    const i = name.indexOf(separator);
    if (i <= 0) continue;
    const artist = name.slice(0, i).trim();
    const song = name.slice(i + separator.length).trim();
    if (!artist || !song) continue;
    title = song;
    singer = artist;
    break;
  }
  return { id: hash(filePath), title, singer, ext, name: entry.name, path: filePath };
}

function searchable(value) {
  const chars = Array.from(value.toUpperCase());
  return [value.toLowerCase(), chars.map(ch => pinyin[ch] || ch).join('').toLowerCase(),
    chars.map(ch => (pinyin[ch] || ch)[0]).join('').toLowerCase()]
    .map(value => value.replace(/\s+/g, ''));
}

class Library {
  constructor(dataDir) {
    this.configPath = path.join(dataDir, 'openlist.json');
    this.catalogPath = path.join(dataDir, 'catalog.json');
    this.config = readJson(this.configPath, null);
    this.catalog = readJson(this.catalogPath, {});
    this.scan = { running: false, folders: 0, files: 0, error: '' };
    this.saving = false;
    this.reindex();
  }

  reindex() {
    const songs = this.config && this.catalog.source === this.config.source ? this.catalog.songs : [];
    this.songs = new Map(songs.map(song => [song.id, song]));
    this.searchIndex = songs.map(song => {
      const title = searchable(song.title);
      const singer = searchable(song.singer);
      return { song, title, singer, all: [...title, ...singer, ...searchable(song.name)] };
    });
  }

  settings() {
    const { server = '', alternateServers = [], username = '', root = '/', token = '', password = '' } = this.config || {};
    return { server, alternateServers, username, root, connected: Boolean(this.config), hasToken: Boolean(token), hasPassword: Boolean(password),
      count: this.songs.size, scannedAt: this.catalog.source === this.config?.source ? this.catalog.scannedAt || null : null,
      scan: this.scan };
  }

  supportsServer(server) {
    return server === this.config?.server || Boolean(this.config?.alternateServers?.includes(server));
  }

  async authenticate(input) {
    const config = this.config;
    const address = String(input.server ?? '').trim();
    const server = address ? serviceAddress(address) : config.server;
    if (!this.supportsServer(server)) {
      throw new Error('该地址尚未添加到当前曲库。请用已有地址登录，在网盘设置中添加备用地址。');
    }
    const username = String(input.username || '').trim();
    const loginPassword = String(input.loginPassword || '');
    const password = String(input.directoryPassword || '');
    if (username !== config.username) throw new Error('请使用网盘设置中的 OpenList 账号');
    if (username && !loginPassword) throw new Error('请输入 OpenList 登录密码');
    if (config.password && !timingSafeEqual(Buffer.from(hash(config.password)), Buffer.from(hash(password)))) {
      throw new Error('OpenList 目录密码不正确');
    }
    const token = username ? await accountToken(server, username, loginPassword) : '';
    await checkDirectory({ ...config, server, password, token });
    if (this.config.source !== config.source || this.config.password !== config.password ||
        this.saving || !this.supportsServer(server)) {
      throw new Error('网盘设置已更新，请重新登录');
    }
    if (server !== config.server) return { server, token };
    if (this.config.token !== token) {
      const updated = { ...this.config, token };
      writeJson(this.configPath, updated);
      this.config = updated;
    }
  }

  async configure(input) {
    if (this.scan.running || this.saving) throw new Error('当前操作完成后再修改网盘设置');
    this.saving = true;
    try {
      const server = serviceAddress(String(input.server || '').trim());
      const root = folderPath(String(input.root || '/'));
      const username = String(input.username || '').trim();
      const loginPassword = String(input.loginPassword || '');
      const previous = this.config?.server === server ? this.config : null;
      let token = previous?.username === username ? previous.token : '';
      if (loginPassword && !username) throw new Error('请输入 OpenList 账号');
      if (username && loginPassword) {
        token = await accountToken(server, username, loginPassword);
      }
      if (username && !token) throw new Error('请输入 OpenList 登录密码');
      const password = input.directoryPassword === undefined ? previous?.password || '' : String(input.directoryPassword);
      const source = hash(JSON.stringify([server, username, root]));
      const addresses = input.alternateServers === undefined ? previous?.alternateServers || [] : input.alternateServers;
      if (!Array.isArray(addresses) || addresses.some(address => typeof address !== 'string')) {
        throw new Error('备用地址格式无效');
      }
      const alternateServers = [...new Set(addresses.map(address => serviceAddress(address.trim())))].filter(address => address !== server);
      const config = { server, alternateServers, username, root, token, password, source };
      await checkDirectory(config);
      const changed = this.config?.source !== source;
      writeJson(this.configPath, config);
      this.config = config;
      if (changed) {
        this.scan = { running: false, folders: 0, files: 0, error: '' };
        this.reindex();
      }
      return changed;
    } finally {
      this.saving = false;
    }
  }

  startScan(connection) {
    if (!this.config) throw new Error('请先保存 OpenList 连接设置');
    if (this.scan.running || this.saving) throw new Error('已有网盘操作正在进行');
    this.scan = { running: true, folders: 0, files: 0, error: '' };
    this.scanFolders({ ...this.config, ...connection }).catch(error => { this.scan.error = error.message; })
      .finally(() => { this.scan.running = false; });
  }

  async scanFolders(config) {
    const folders = [config.root];
    const songs = new Map();
    for (let i = 0; i < folders.length; i++) {
      const folder = folders[i];
      if (folders.length > 10000 || folder.split('/').length > 66) throw new Error('网盘目录过多或过深，请缩小扫描范围');
      let page = 1;
      while (true) {
        const data = await openListRequest(config.server, 'fs/list',
          { path: folder, password: config.password, page, per_page: PAGE_SIZE, refresh: page === 1 }, config.token)
          .catch(error => {
            throw new Error(`扫描目录 ${folder} 失败。 ${error.message}`, { cause: error });
          });
        const entries = Array.isArray(data.content) ? data.content : [];
        for (const entry of entries) {
          const target = childPath(folder, entry.name);
          if (entry.is_dir) folders.push(target);
          else if (MEDIA.has(path.posix.extname(entry.name).slice(1).toLowerCase())) {
            const song = fromFile(entry, target);
            songs.set(song.id, song);
          }
        }
        this.scan.files = songs.size;
        if (songs.size > 100000 || page > 10000) throw new Error('歌曲目录过大，请缩小扫描范围');
        if (page * PAGE_SIZE >= (Number(data.total) || 0)) break;
        if (!entries.length) throw new Error('OpenList 返回的分页数据不完整，请重新扫描');
        page++;
      }
      this.scan.folders = i + 1;
    }
    const sorted = [...songs.values()].sort((a, b) => a.title.localeCompare(b.title, 'zh-Hans-CN'));
    const catalog = { source: config.source, songs: sorted, scannedAt: new Date().toISOString() };
    writeJson(this.catalogPath, catalog);
    this.catalog = catalog;
    this.reindex();
  }

  search(query, page, filter = null, field = '') {
    const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
    const scope = field === 'title' || field === 'singer' ? field : 'all';
    const items = this.searchIndex.filter(item =>
      (!filter || filter.has(item.song.id)) && terms.every(term => item[scope].some(key => key.includes(term))));
    const offset = (page - 1) * 24;
    return { total: items.length, page, pageSize: 24, songs: items.slice(offset, offset + 24).map(item => publicSong(item.song)) };
  }

  async media(song, connection) {
    if (!this.config || this.songs.get(song.id) !== song) throw new Error('该歌曲不在当前曲库');
    const config = { ...this.config, ...connection };
    const data = await openListRequest(config.server, 'fs/get', { path: song.path, password: config.password }, config.token);
    if (data.is_dir || !data.raw_url) throw new Error('OpenList 没有返回文件播放地址');
    const url = new URL(data.raw_url, config.server + '/');
    if (url.origin !== new URL(config.server).origin || url.username || url.password) {
      throw new Error('媒体地址不在指定的 OpenList 服务，请在 OpenList 启用 Web 代理');
    }
    return url;
  }
}

function publicSong({ id, title, singer, ext }) { return { id, title, singer, ext }; }

module.exports = { Library, publicSong, readJson, writeJson };
