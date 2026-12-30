'use strict';

const byId = id => document.getElementById(id);
const mode = location.pathname === '/m' ? 'mobile' : location.pathname === '/settings' ? 'settings' : 'tv';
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

function feedback(message, error = false) {
  clearTimeout(messageTimer);
  set('message', message);
  byId('message').classList.toggle('error', error);
  show('message', true);
  messageTimer = setTimeout(() => show('message', false), 4200);
}

async function api(url, data) {
  const response = await fetch(url, data === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });
  const result = await response.json();
  if (!response.ok) {
    if (response.status === 401 && url !== '/api/login') view(false);
    throw new Error(result.error || '请求失败');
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
  signedIn = authorized;
  show('login', !needsSetup && !authorized);
  show('nav', authorized);
  show('logout', authorized);
  show('settings', needsSetup || authorized && mode === 'settings');
  show('setupHint', needsSetup);
  show('scanPanel', authorized && mode === 'settings');
  set('saveSettings', needsSetup ? '连接并进入' : '连接并保存');
  show('room', authorized && mode !== 'settings');
  if (!authorized && mediaUrl) disconnectPlayer();
}

function stageMessage(message) {
  byId('stageMessage').querySelector('p').textContent = message;
  show('stageMessage', Boolean(message));
}

function renderPlayerSummary(state) {
  const song = state.queue[0]?.song;
  set('nowTitle', song?.title || '等待点歌');
  set('nowSinger', song?.singer || '');
  for (const button of document.querySelectorAll('[data-action]')) button.disabled = !song;
  if (document.activeElement !== byId('volume')) byId('volume').value = Math.round(state.volume * 100);
  byId('play').disabled = !song;
  if (mode === 'mobile') {
    set('play', state.paused ? '继续' : '暂停');
    show('track', state.tracks > 1);
    set('track', state.track === 1 ? '伴唱' : '原唱');
    set('playerStatus', state.tv ? '电视播放器已连接' : '请在电视浏览器打开「电视播放」');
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
  set('queueCount', state.queue.length + ' 首');
  show('queueEmpty', !state.queue.length);
  byId('queue').replaceChildren(...state.queue.map(({ id, song }, index) => itemRow(song, index ? [
    { label: '下一首', run: async () => { await api('/api/queue/edit', { id, action: 'next' }); await poll(); } },
    { label: '移除', run: async () => { await api('/api/queue/edit', { id, action: 'remove' }); await poll(); } },
  ] : [], index === 0 ? '♪ ' : (index + 1) + '. ')));
  show('historyBox', Boolean(state.history.length));
  byId('history').replaceChildren(...state.history.slice(0, 15).map(({ song }) => itemRow(song, [
    { label: '再点一次', run: () => order(song) },
  ])));
}

async function songs(page = searchPage) {
  const version = ++resultsVersion;
  const query = byId('query').value;
  const params = new URLSearchParams({ q: query, page, filter: favoritesOnly ? 'favorites' : '' });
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
    settings.username.value = library.username;
    settings.root.value = library.root;
    settings.loginPassword.placeholder = library.hasToken ? '留空沿用已登录账号' : '访客访问可留空';
    settings.directoryPassword.placeholder = library.hasPassword ? '留空保留已保存的目录密码' : '没有目录密码可留空';
    settingsLoaded = true;
  }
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
      set('play', '启用播放');
      set('playerStatus', '首次播放需要点击「启用播放」');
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
  if (!result.owner || !media) {
    if (mediaUrl) disconnectPlayer();
    playerEntry = '';
    show('track', false);
    if (!result.owner) {
      stageMessage('另一台电视正在播放');
      set('playerStatus', '可以在本页搜索和点歌');
    } else {
      stageMessage('等待点歌');
      set('playerStatus', '从曲库点歌，或打开手机点歌页');
    }
    return;
  }
  if (playerEntry !== result.entry) {
    disconnectPlayer();
    playerEntry = result.entry;
    playerError = '';
    replaySeen = state.replay;
  }
  show('track', media.tracks > 1);
  set('track', state.track === 1 ? '伴唱' : '原唱');
  if (media.error || playerError) {
    stageMessage(media.error || playerError);
    set('playerStatus', '可以切到下一首');
    return;
  }
  if (!media.ready) {
    stageMessage('正在准备播放…');
    set('playerStatus', '正在从 OpenList 读取媒体');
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
  set('play', autoplayBlocked ? '启用播放' : state.paused ? '继续' : '暂停');
  set('playerStatus', autoplayBlocked ? '首次播放需要点击「启用播放」' : state.paused ? '已暂停' : '');
}

async function poll() {
  if (polling) return;
  polling = true;
  try {
    room = await api('/api/state');
    view(true);
    const library = room.library;
    if (mode === 'settings') {
      renderSettings(library);
      return;
    }
    renderPlayerSummary(room);
    renderQueue(room);
    set('libraryCount', library.count + ' 首');
    const key = JSON.stringify([library.server, library.root, library.scannedAt, library.count,
      library.scan.running, library.scan.error, room.favorites]);
    if (key !== catalogKey) { catalogKey = key; await songs(); }
    if (mode === 'tv') await tick(room);
  } catch (error) {
    if (signedIn) set('playerStatus', error.message);
    else view(false);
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

document.querySelector('nav a[href="/' + (mode === 'mobile' ? 'm' : mode) + '"]')?.setAttribute('aria-current', 'page');
byId('room').classList.toggle('remote', mode === 'mobile');
show('stage', mode === 'tv');
show('fullscreen', mode === 'tv');
show('progress', mode === 'tv');
byId('loginForm').addEventListener('submit', async event => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button');
  button.disabled = true;
  try {
    await api('/api/login', {
      username: login.username.value,
      loginPassword: login.loginPassword.value,
      directoryPassword: login.directoryPassword.value,
    });
    login.loginPassword.value = '';
    login.directoryPassword.value = '';
    await poll();
  } catch (error) { feedback(error.message, true); }
  finally { button.disabled = false; }
});
byId('logout').addEventListener('click', async () => {
  try { await api('/api/logout', {}); } finally { location.reload(); }
});
byId('settingsForm').addEventListener('submit', async event => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button');
  button.disabled = true;
  try {
    const formData = {
      server: settings.server.value, root: settings.root.value, username: settings.username.value,
      loginPassword: settings.loginPassword.value,
      ...(settings.directoryPassword.value ? { directoryPassword: settings.directoryPassword.value } : {}),
    };
    if (needsSetup) {
      await api('/api/setup', formData);
      location.replace(mode === 'mobile' ? '/m' : '/tv');
      return;
    }
    await api('/api/settings', formData);
    settings.loginPassword.value = '';
    settings.directoryPassword.value = '';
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
for (const id of ['allSongs', 'favorites']) {
  byId(id).addEventListener('click', () => {
    favoritesOnly = id === 'favorites';
    byId('allSongs').setAttribute('aria-pressed', !favoritesOnly);
    byId('favorites').setAttribute('aria-pressed', favoritesOnly);
    songs(1);
  });
}
byId('prevPage').onclick = () => songs(searchPage - 1);
byId('nextPage').onclick = () => songs(searchPage + 1);
byId('play').onclick = () => {
  if (mode === 'tv' && (autoplayBlocked || room?.paused)) {
    autoplayBlocked = false;
    if (video.readyState >= 2) tryPlay();
    action('resume');
  } else action(room?.paused ? 'resume' : 'pause');
};
for (const button of document.querySelectorAll('[data-action]')) button.onclick = () => action(button.dataset.action);
byId('track').onclick = () => action('track', { track: room?.track === 1 ? 0 : 1 });
byId('fullscreen').onclick = () => {
  if (document.fullscreenElement) document.exitFullscreen?.();
  else if (byId('stage').requestFullscreen) byId('stage').requestFullscreen().catch(() => feedback('浏览器未允许全屏', true));
  else video.webkitEnterFullscreen?.();
};
byId('volume').onchange = event => action('volume', { volume: Number(event.target.value) / 100 });
byId('seek').onchange = event => { if (Number.isFinite(video.duration)) video.currentTime = Number(event.target.value) * video.duration / 100; };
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
    const status = await api('/api/setup');
    needsSetup = !status.configured;
    for (const [id, field, required] of [
      ['loginAccount', login.username, status.requiresAccount],
      ['loginSecret', login.loginPassword, status.requiresAccount],
      ['loginDirectory', login.directoryPassword, status.requiresDirectoryPassword],
    ]) {
      show(id, required);
      field.required = required;
      field.disabled = !required;
    }
    if (needsSetup) view(false);
    else await poll();
  } catch {
    feedback('无法读取网盘配置状态，请刷新页面重试', true);
  }
}
initialize();
setInterval(() => { if (signedIn) poll(); }, 1700);
