'use strict';

const byId = id => document.getElementById(id);
const mobile = /^\/m\/?$/.test(location.pathname);
const drawer = byId('drawer');
const panelTitles = { songs: '点歌', queue: '已点', favorites: '收藏', history: '已唱', remote: '遥控', settings: '网盘设置', pairing: '扫码点歌' };
const homePath = mobile ? '/m' : '/tv';
const invitation = mobile ? new URLSearchParams(location.hash.slice(1)).get('join') : null;
let roomId = new URLSearchParams(location.search).get('room');
let panel = '';
let wantsPlayer = !mobile && matchMedia('(min-width: 800px)').matches;
let ownsPlayer = false;
let opener;
const playerId = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
const video = byId('video');
const settings = byId('settingsForm').elements;
const login = byId('loginForm').elements;
let signedIn = false;
let needsSetup = false;
let room;
let polling = false;
let settingsLoaded = false;
let searchPage = 1;
let resultsVersion = 0;
let favoritesOnly = false;
let playerEntry = '';
let mediaUrl = '';
let hls;
let replaySeen = 0;
let autoplayBlocked = false;
let playerError = '';
let messageTimer;
let queueKey = '';
let catalogKey = '';

const show = (id, value) => { byId(id).hidden = !value; };
const set = (id, value) => { byId(id).textContent = value; };

function setSetupMode(required) {
  needsSetup = required;
  show('loginRoot', required);
  show('setupHint', required);
  show('savedAddressHint', !required);
  login.root.disabled = !required;
  login.server.required = required;
}

function showPassword(input, visible) {
  const button = input.closest('.password-field').querySelector('.password-toggle');
  input.type = visible ? 'text' : 'password';
  button.setAttribute('aria-pressed', visible);
}

function clearPasswords(form) {
  for (const input of [form.loginPassword, form.directoryPassword]) {
    input.value = '';
    showPassword(input, false);
  }
}

for (const field of document.querySelectorAll('.password-field')) {
  const input = field.querySelector('input');
  const button = byId('passwordToggle').content.firstElementChild.cloneNode(true);
  button.setAttribute('aria-label', input.name === 'loginPassword' ? '显示登录密码' : '显示目录密码');
  button.onclick = () => showPassword(input, input.type === 'password');
  field.append(button);
}

function feedback(message, error = false) {
  clearTimeout(messageTimer);
  const id = drawer.open ? 'drawerMessage' : 'message';
  show('message', false);
  show('drawerMessage', false);
  set(id, message);
  byId(id).classList.toggle('error', error);
  show(id, true);
  messageTimer = setTimeout(() => show(id, false), 4200);
}

function roomUrl(path, id = roomId) {
  const url = new URL(path, location.origin);
  if (id) url.searchParams.set('room', id);
  return url;
}

async function api(path, data) {
  const headers = new Headers();
  if (invitation !== null) headers.set('X-KTV-Invite', invitation);
  const request = { headers };
  if (data !== undefined) {
    headers.set('Content-Type', 'application/json');
    request.method = 'POST';
    request.body = JSON.stringify(data);
  }
  const response = await fetch(roomUrl(path), request);
  const result = await response.json();
  if (!response.ok) {
    if (response.status === 401 && path !== '/api/login') view(false);
    const error = new Error(result.error || '请求失败');
    error.status = response.status;
    throw error;
  }
  return result;
}

function disconnectPlayer() {
  if (hls) { hls.destroy(); hls = null; }
  video.pause();
  video.removeAttribute('src');
  video.load();
  mediaUrl = '';
}

function view(authorized) {
  const entering = authorized && !signedIn;
  signedIn = authorized;
  show('login', !authorized);
  show('pairingError', false);
  show('nav', authorized);
  show('room', authorized && !mobile);
  if (entering && invitation === null && (location.hash === '#settings' || location.pathname === '/settings')) openPanel('settings');
  else if (entering && mobile) openPanel('songs');
  if (!authorized) {
    if (drawer.open) drawer.close();
    if (mediaUrl) disconnectPlayer();
    ownsPlayer = false;
  }
}

function openPanel(name, trigger) {
  const changed = panel !== name;
  panel = name;
  favoritesOnly = name === 'favorites';
  set('drawerTitle', panelTitles[name]);
  show('libraryView', name === 'songs' || favoritesOnly);
  for (const section of ['queue', 'history', 'remote', 'settings', 'pairing']) show(section + 'View', name === section);
  for (const button of document.querySelectorAll('[data-view]')) {
    button.setAttribute('aria-pressed', button.dataset.view === name);
  }
  const wasOpen = drawer.open;
  if (!wasOpen) {
    opener = trigger;
    if (mobile) drawer.show();
    else drawer.showModal();
  }
  if (changed) byId('drawerBody').scrollTop = 0;
  if ((changed || !wasOpen) && (name === 'songs' || favoritesOnly)) songs(1);
  if (name === 'pairing') renderPairing();
}

async function renderPairing() {
  show('pairingQr', false);
  show('pairingLink', false);
  show('pairingTvLink', false);
  try {
    const { token } = await api('/api/rooms/invite', {});
    const link = roomUrl('/m');
    link.hash = new URLSearchParams({ join: token });
    byId('pairingLink').href = link;
    show('pairingLink', true);
    if (mobile) {
      byId('pairingTvLink').href = roomUrl('/tv');
      show('pairingTvLink', true);
    }
    const qr = qrcode(0, 'M');
    qr.addData(link.href);
    qr.make();
    const canvas = byId('pairingQr');
    const cell = 8;
    const border = 4;
    const modules = qr.getModuleCount();
    canvas.width = canvas.height = (modules + border * 2) * cell;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#000';
    for (let row = 0; row < modules; row++) {
      for (let col = 0; col < modules; col++) {
        if (qr.isDark(row, col)) ctx.fillRect((col + border) * cell, (row + border) * cell, cell, cell);
      }
    }
    show('pairingQr', true);
  } catch (error) { feedback(error.message, true); }
}

function releasePlayer() {
  if (!ownsPlayer) return;
  const body = new Blob([JSON.stringify({ playerId })], { type: 'application/json' });
  navigator.sendBeacon(roomUrl('/api/player/release'), body);
}

function stageMessage(message) {
  byId('stageMessage').querySelector('p').textContent = message;
  show('stageMessage', Boolean(message));
}

function renderPlayerSummary(state) {
  const song = state.queue[0]?.song;
  const next = state.queue[1]?.song;
  set('nowTitle', song?.title || '等待点歌');
  set('nowSinger', song?.singer || '');
  set('remoteTitle', song?.title || '等待点歌');
  set('remoteSinger', song?.singer || '');
  set('nextTitle', next ? '下一首 · ' + next.title : '');
  show('nextTitle', Boolean(next));
  set('connection', 'OpenList · ' + state.library.count + ' 首');
  byId('connection').toggleAttribute('data-active', state.library.connected);
  byId('playStatus').toggleAttribute('data-active', ownsPlayer);
  set('drawerSummary', state.library.count + ' 首歌曲 · ' + (state.tv ? '电视播放器已连接' : '电视播放器未连接'));
  for (const button of document.querySelectorAll('[data-action]')) button.disabled = !song;
  for (const input of document.querySelectorAll('[data-volume]')) {
    if (document.activeElement !== input) input.value = Math.round(state.volume * 100);
  }
  for (const button of document.querySelectorAll('[data-player-play]')) {
    button.disabled = !song;
    button.textContent = ownsPlayer && autoplayBlocked ? '启用播放' : state.paused ? '继续' : '暂停';
  }
  for (const button of document.querySelectorAll('[data-track]')) {
    button.hidden = state.tracks <= 1;
    button.textContent = state.track === 1 ? '伴唱' : '原唱';
  }
}

function itemRow(song, actions = [], prefix = '') {
  const row = document.createElement('li');
  const meta = document.createElement('div');
  meta.className = 'song-meta';
  const title = document.createElement('strong');
  title.textContent = prefix + song.title;
  const singer = document.createElement('small');
  singer.textContent = song.singer;
  meta.append(title, singer);
  row.append(meta);
  const buttons = document.createElement('div');
  buttons.className = 'item-actions';
  for (const { label, run, pressed } of actions) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    if (pressed !== undefined) button.setAttribute('aria-pressed', pressed);
    button.addEventListener('click', async () => {
      button.disabled = true;
      try { await run(); } catch (error) { feedback(error.message, true); }
      finally { button.disabled = false; }
    });
    buttons.append(button);
  }
  if (actions.length) row.append(buttons);
  return row;
}

async function order(song) {
  await api('/api/queue', { songId: song.id });
  feedback('已点「' + song.title + '」');
  await poll();
}

function renderQueue(state) {
  const key = JSON.stringify([state.queue, state.history]);
  if (queueKey === key) return;
  queueKey = key;
  set('queueBadge', state.queue.length);
  set('drawerQueueBadge', state.queue.length);
  show('queueEmpty', !state.queue.length);
  byId('queue').replaceChildren(...state.queue.map(({ id, song }, index) => itemRow(song, index ? [
    { label: '下一首', run: async () => { await api('/api/queue/edit', { id, action: 'next' }); await poll(); } },
    { label: '移除', run: async () => { await api('/api/queue/edit', { id, action: 'remove' }); await poll(); } },
  ] : [], index === 0 ? '当前 · ' : (index + 1) + '. ')));
  show('historyEmpty', !state.history.length);
  byId('history').replaceChildren(...state.history.map(({ song }) => itemRow(song, [
    { label: '再点一次', run: () => order(song) },
  ])));
}

async function songs(page = searchPage) {
  const version = ++resultsVersion;
  const query = byId('query').value;
  const params = new URLSearchParams({
    q: query, page, field: byId('searchField').value, filter: favoritesOnly ? 'favorites' : '',
  });
  try {
    const result = await api('/api/songs?' + params);
    if (version !== resultsVersion) return;
    const lastPage = Math.max(1, Math.ceil(result.total / result.pageSize));
    if (page > lastPage) return songs(lastPage);
    searchPage = page;
    const favorites = new Set(room?.favorites || []);
    byId('songs').replaceChildren(...result.songs.map(song => itemRow(song, [
      { label: favorites.has(song.id) ? '已收藏' : '收藏', pressed: favorites.has(song.id), run: async () => {
        const result = await api('/api/favorites', { songId: song.id });
        if (room) room.favorites = result.favorites;
        await songs();
      } },
      { label: '点歌', run: () => order(song) },
    ])));
    set('libraryEmpty', !room?.library.connected ? '请先到「网盘设置」连接 OpenList。'
      : room.library.scan.running && !room.library.count ? '正在扫描网盘歌曲…'
      : room.library.scan.error && !room.library.count ? '扫描失败，请到「网盘设置」检查并重试。'
      : !room.library.count ? '曲库为空，请到「网盘设置」点立即加歌。'
      : favoritesOnly && !query ? '还没有收藏歌曲' : '没有匹配的歌曲');
    show('libraryEmpty', !result.songs.length);
    show('pagination', lastPage > 1);
    set('pageNumber', page + ' / ' + lastPage);
    byId('prevPage').disabled = page <= 1;
    byId('nextPage').disabled = page >= lastPage;
  } catch (error) {
    if (signedIn && version === resultsVersion) feedback(error.message, true);
  }
}

function renderSettings(library) {
  if (!settingsLoaded) {
    settings.server.value = library.server;
    settings.alternateServers.value = (library.alternateServers || []).join('\n');
    settings.username.value = library.username;
    settings.root.value = library.root;
    settings.loginPassword.placeholder = library.hasToken ? '留空沿用已登录账号' : '访客访问可留空';
    settings.directoryPassword.placeholder = library.hasPassword ? '留空保留已保存的目录密码' : '没有目录密码可留空';
    settingsLoaded = true;
  }
  set('connectedServer', '当前连接 · ' + library.connectedServer);
  const { scan } = library;
  byId('scanButton').disabled = !library.connected || scan.running;
  set('scanStatus', scan.running ? '已扫描 ' + scan.folders + ' 个目录，发现 ' + scan.files + ' 首'
    : scan.error ? scan.error + '。上次曲库已保留。'
    : library.scannedAt ? '已入库 ' + library.count + ' 首'
    : library.connected ? '连接成功，可以开始扫描。' : '连接 OpenList 后即可扫描。');
}

function loadMedia(url) {
  disconnectPlayer();
  mediaUrl = url;
  if (window.Hls?.isSupported()) {
    hls = new Hls({ enableWorker: true });
    hls.on(Hls.Events.ERROR, (_, data) => {
      if (data.fatal) playerError = '浏览器无法播放此媒体，可以切到下一首';
    });
    hls.loadSource(url);
    hls.attachMedia(video);
  } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
    video.src = url;
  } else {
    playerError = '此浏览器不支持 HLS 播放';
  }
}

function tryPlay() {
  video.play().catch(error => {
    if (error.name === 'NotAllowedError') {
      autoplayBlocked = true;
      renderPlayerSummary(room);
      set('playStatus', '点击「启用播放」开始');
    }
  });
}

function applyTrack(track) {
  if (hls && hls.audioTracks.length > 1) {
    if (hls.audioTrack !== track) hls.audioTrack = track;
    return;
  }
  if (video.audioTracks?.length > 1) {
    for (let i = 0; i < video.audioTracks.length; i++) video.audioTracks[i].enabled = i === track;
  }
}

async function tick(state) {
  const result = await api('/api/player/tick', { playerId });
  const media = result.media;
  ownsPlayer = result.owner;
  show('playHere', !ownsPlayer);
  if (!result.owner || !media) {
    if (mediaUrl) disconnectPlayer();
    playerEntry = '';
    if (!result.owner) {
      wantsPlayer = false;
      stageMessage('另一台电视正在播放');
      set('playStatus', '遥控模式');
    } else {
      stageMessage('等待点歌');
      set('playStatus', '待播放');
    }
    return;
  }
  if (playerEntry !== result.entry) {
    disconnectPlayer();
    playerEntry = result.entry;
    playerError = '';
    replaySeen = state.replay;
  }
  if (media.error || playerError) {
    stageMessage(media.error || playerError);
    set('playStatus', '播放失败');
    return;
  }
  if (!media.ready) {
    stageMessage('正在准备播放…');
    set('playStatus', '读取 OpenList');
    return;
  }
  if (mediaUrl !== media.url) loadMedia(media.url);
  stageMessage(video.readyState < 2 ? '正在缓冲…' : '');
  video.volume = state.volume;
  applyTrack(state.track);
  if (replaySeen !== state.replay) {
    replaySeen = state.replay;
    video.currentTime = 0;
  }
  if (state.paused) video.pause();
  else if (video.paused && !autoplayBlocked && video.readyState >= 2) tryPlay();
  set('playStatus', autoplayBlocked ? '点击「启用播放」开始' : state.paused ? '已暂停' : '播放中');
}

async function poll() {
  if (polling) return;
  polling = true;
  try {
    if (!roomId && invitation === null) {
      const space = await api('/api/rooms', {});
      roomId = space.id;
      const url = new URL(location.href);
      url.searchParams.set('room', roomId);
      window.history.replaceState(null, '', url);
    }
    room = await api('/api/state');
    document.querySelector('.brand').href = invitation === null ? roomUrl(homePath) : location.href;
    view(true);
    const library = room.library;
    if (invitation === null) renderSettings(library);
    renderQueue(room);
    const key = JSON.stringify([library.server, library.root, library.scannedAt, library.count,
      library.scan.running, library.scan.error, room.favorites]);
    if (key !== catalogKey) {
      catalogKey = key;
      if (drawer.open && (panel === 'songs' || panel === 'favorites')) songs();
    }
    if (wantsPlayer) await tick(room);
    else if (!mobile) {
      stageMessage(room.tv ? '另一台电视正在播放' : '点击「在本机播放」启用播放器');
      set('playStatus', '遥控模式');
    }
    renderPlayerSummary(room);
  } catch (error) {
    if (error.status === 404 || (invitation !== null && error.status === 403)) {
      view(false);
      show('login', false);
      set('pairingErrorText', error.message);
      show('pairingError', true);
    } else if (signedIn && !mobile) set('playStatus', error.message);
    else if (invitation !== null) {
      set('pairingErrorText', error.message);
      show('pairingError', true);
    } else view(false);
  } finally { polling = false; }
}

async function action(action, extra = {}) {
  try {
    await api('/api/player/action', { action, ...extra });
    await poll();
  } catch (error) { feedback(error.message, true); }
}

function timeLabel(seconds) {
  if (!Number.isFinite(seconds)) return '0:00';
  return Math.floor(seconds / 60) + ':' + String(Math.floor(seconds % 60)).padStart(2, '0');
}

document.body.classList.toggle('mobile-page', mobile);
document.querySelector('.brand').href = homePath;
byId('ownSpaceLink').href = homePath;
show('mobilePairing', mobile && invitation === null);
show('settingsButton', invitation === null);
if (invitation !== null) set('logout', '离开');
show('drawerClose', !mobile);
for (const button of document.querySelectorAll('[data-open-panel]')) {
  button.onclick = () => openPanel(button.dataset.openPanel, button);
}
for (const button of document.querySelectorAll('[data-view]')) {
  button.onclick = () => openPanel(button.dataset.view, button);
}
byId('drawerClose').onclick = () => drawer.close();
drawer.addEventListener('click', event => {
  if (!mobile && event.target === drawer) {
    const { left, right, top, bottom } = drawer.getBoundingClientRect();
    if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) drawer.close();
  }
});
drawer.addEventListener('close', () => {
  ++resultsVersion;
  show('drawerMessage', false);
  if (signedIn) opener?.focus({ preventScroll: true });
});
byId('loginForm').addEventListener('submit', async event => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    await api(needsSetup ? '/api/setup' : '/api/login', {
      server: login.server.value.trim(),
      username: login.username.value,
      loginPassword: login.loginPassword.value,
      directoryPassword: login.directoryPassword.value,
      ...(needsSetup ? { root: login.root.value } : {}),
    });
    setSetupMode(false);
    clearPasswords(login);
    show('message', false);
    await poll();
  } catch (error) { feedback(error.message, true); }
  finally { button.disabled = false; }
});
byId('logout').addEventListener('click', async () => {
  releasePlayer();
  try {
    if (invitation === null) await api('/api/logout', {});
  } finally { location.replace(homePath); }
});
byId('settingsForm').addEventListener('submit', async event => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    const formData = {
      server: settings.server.value, root: settings.root.value, username: settings.username.value,
      alternateServers: settings.alternateServers.value.split(/\r?\n/).map(address => address.trim()).filter(Boolean),
      loginPassword: settings.loginPassword.value,
      ...(settings.directoryPassword.value ? { directoryPassword: settings.directoryPassword.value } : {}),
    };
    await api('/api/settings', formData);
    clearPasswords(settings);
    settingsLoaded = false;
    feedback('OpenList 连接已保存');
    await poll();
  } catch (error) { feedback(error.message, true); }
  finally { button.disabled = false; }
});
byId('scanButton').addEventListener('click', async () => {
  try { await api('/api/scan', {}); await poll(); }
  catch (error) { feedback(error.message, true); }
});
byId('searchForm').addEventListener('submit', event => { event.preventDefault(); songs(1); });
byId('searchField').onchange = () => songs(1);
for (const key of [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ', '退格', '清空']) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = key;
  button.onclick = () => {
    const input = byId('query');
    input.value = key === '清空' ? '' : key === '退格' ? input.value.slice(0, -1) : input.value + key;
    songs(1);
  };
  byId('keys').append(button);
}
byId('prevPage').onclick = () => songs(searchPage - 1);
byId('nextPage').onclick = () => songs(searchPage + 1);
byId('playHere').onclick = () => {
  wantsPlayer = true;
  poll();
};
for (const button of document.querySelectorAll('[data-player-play]')) button.onclick = () => {
  if (ownsPlayer && (autoplayBlocked || room?.paused)) {
    autoplayBlocked = false;
    if (video.readyState >= 2) tryPlay();
    action('resume');
  } else action(room?.paused ? 'resume' : 'pause');
};
for (const button of document.querySelectorAll('[data-action]')) button.onclick = () => action(button.dataset.action);
for (const button of document.querySelectorAll('[data-track]')) {
  button.onclick = () => action('track', { track: room?.track === 1 ? 0 : 1 });
}
byId('fullscreen').onclick = () => {
  if (document.fullscreenElement) document.exitFullscreen?.();
  else if (byId('room').requestFullscreen) byId('room').requestFullscreen().catch(() => feedback('浏览器未允许全屏', true));
  else video.webkitEnterFullscreen?.();
};
for (const input of document.querySelectorAll('[data-volume]')) {
  input.onchange = () => action('volume', { volume: Number(input.value) / 100 });
}
byId('seek').oninput = event => { if (Number.isFinite(video.duration)) video.currentTime = Number(event.target.value) * video.duration / 100; };
video.ontimeupdate = () => {
  const seek = byId('seek');
  seek.disabled = !Number.isFinite(video.duration) || video.duration <= 0;
  if (!seek.disabled && document.activeElement !== seek) seek.value = 100 * video.currentTime / video.duration;
  set('time', timeLabel(video.currentTime) + ' / ' + timeLabel(video.duration));
};
video.onended = async () => {
  try { await api('/api/player/ended', { playerId, entry: playerEntry }); await poll(); }
  catch (error) { feedback(error.message, true); }
};
video.onerror = () => { if (mediaUrl && video.error) playerError = '这个媒体文件无法播放'; };
async function initialize() {
  try {
    if (invitation !== null) {
      await poll();
      return;
    }
    const status = await api('/api/setup');
    setSetupMode(!status.configured);
    if (needsSetup) view(false);
    else await poll();
  } catch {
    feedback('无法读取网盘配置状态，请刷新页面重试', true);
  }
}
initialize();
window.addEventListener('pagehide', releasePlayer);
setInterval(() => { if (signedIn) poll(); }, 1700);
