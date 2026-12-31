'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
const ffprobe = process.env.FFPROBE_PATH || 'ffprobe';

function probe(input, signal) {
  return new Promise((resolve, reject) => {
    execFile(ffprobe, ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name:stream_disposition=attached_pic',
      '-of', 'json', input], { timeout: 25000, signal, windowsHide: true }, (error, stdout) => {
      if (error) return reject(new Error('无法识别这个媒体文件，请检查 OpenList 是否可以播放'));
      try { resolve(JSON.parse(stdout).streams || []); }
      catch { reject(new Error('媒体轨道信息无法读取')); }
    });
  });
}

function playlistArgs(folder, prefix) {
  return ['-f', 'hls', '-hls_time', '4', '-hls_list_size', '0',
    '-hls_playlist_type', 'event', '-hls_flags', 'temp_file',
    '-hls_segment_filename', path.join(folder, prefix + '%05d.ts'), path.join(folder, prefix + '.m3u8')];
}

function startFfmpeg(input, folder, video, audioCount, signal) {
  const args = ['-nostdin', '-y', '-v', 'error', '-threads', '2', '-i', input];
  const videoArgs = video ? ['-map', '0:V:0', '-c:v',
    ...(video.codec_name === 'h264' ? ['copy'] : ['libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
      '-force_key_frames', 'expr:gte(t,n_forced*4)', '-threads', '2'])] : ['-vn'];
  const multi = Boolean(video && audioCount > 1);
  if (multi) {
    args.push(...videoArgs, '-an', ...playlistArgs(folder, 'video'));
    for (let i = 0; i < 2; i++) {
      args.push('-map', '0:a:' + i, '-vn', '-c:a', 'aac', '-ac', '2', ...playlistArgs(folder, 'audio' + i));
    }
  } else {
    args.push(...videoArgs, '-map', '0:a:0?', '-c:a', 'aac', '-ac', '2', ...playlistArgs(folder, 'index'));
  }
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpeg, args, { signal, stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true });
    const timeout = setTimeout(() => proc.kill(), 20 * 60 * 1000);
    proc.on('error', () => { clearTimeout(timeout); reject(new Error('无法启动 FFmpeg 播放处理')); });
    proc.on('close', code => {
      clearTimeout(timeout);
      if (code === 0) resolve();
      else reject(new Error('视频处理失败，请检查原文件的封装和编码'));
    });
  });
}

class Playback {
  constructor(library, port, roomId) {
    this.library = library;
    this.port = port;
    this.roomId = roomId;
    this.job = null;
  }

  stop() {
    const job = this.job;
    this.job = null;
    if (job) {
      job.abort.abort();
      job.done.finally(() => {
        for (const file of fs.readdirSync(job.dir)) fs.unlinkSync(path.join(job.dir, file));
        fs.rmdirSync(job.dir);
      }).catch(() => {});
    }
  }

  prepare(item, song, connection) {
    const server = connection?.server || this.library.config.server;
    if (this.job?.item !== item || this.job.server !== server) {
      this.stop();
      const job = {
        id: randomUUID(), item, server, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'maidong-web-')),
        playlist: 'index.m3u8', tracks: 1, required: [], error: '', abort: new AbortController(),
      };
      this.job = job;
      job.done = this.generate(job, song, connection).catch(error => { job.error = error.message; });
    }
    const job = this.job;
    const ready = !job.error && job.required.length > 0 &&
      job.required.every(file => fs.existsSync(path.join(job.dir, file)));
    return { ready, error: job.error, tracks: job.tracks,
      url: ready ? '/media/' + this.roomId + '/' + job.id + '/' + job.playlist : null };
  }

  async generate(job, song, connection) {
    job.upstream = await this.library.media(song, connection);
    job.abort.signal.throwIfAborted();
    const input = 'http://127.0.0.1:' + this.port + '/internal/media/' + this.roomId + '/' + job.id;
    const streams = await probe(input, job.abort.signal);
    const video = streams.find(stream => stream.codec_type === 'video' && !stream.disposition?.attached_pic);
    const audioCount = streams.filter(stream => stream.codec_type === 'audio').length;
    if (!video && !audioCount) throw new Error('媒体文件没有可播放的音视频轨道');
    if (video && audioCount > 1) {
      job.tracks = 2;
      job.playlist = 'main.m3u8';
      job.required = ['main.m3u8', 'video.m3u8', 'audio0.m3u8', 'audio1.m3u8'];
      fs.writeFileSync(path.join(job.dir, job.playlist), [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="vocals",NAME="原唱",DEFAULT=YES,AUTOSELECT=YES,URI="audio0.m3u8"',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="vocals",NAME="伴唱",DEFAULT=NO,AUTOSELECT=YES,URI="audio1.m3u8"',
        '#EXT-X-STREAM-INF:BANDWIDTH=8000000,AUDIO="vocals"',
        'video.m3u8',
        '',
      ].join('\n'));
    } else {
      job.required = ['index.m3u8'];
    }
    await startFfmpeg(input, job.dir, video, audioCount, job.abort.signal);
  }

  file(id, name) {
    if (this.job?.id !== id || !/^(?:main|index|video|audio[01])(?:\.m3u8|\d{5,}\.ts)$/.test(name)) return null;
    const file = path.join(this.job.dir, name);
    return fs.existsSync(file) ? file : null;
  }

  async serveInput(req, res, id) {
    const job = this.job;
    if (req.socket.remoteAddress !== '127.0.0.1' && req.socket.remoteAddress !== '::ffff:127.0.0.1' &&
        req.socket.remoteAddress !== '::1' || job?.id !== id || !job.upstream) {
      res.writeHead(404).end();
      return;
    }
    const abort = new AbortController();
    res.on('close', () => abort.abort());
    let upstream;
    try {
      upstream = await fetch(job.upstream, {
        method: req.method,
        headers: { 'Accept-Encoding': 'identity', ...(req.headers.range ? { Range: req.headers.range } : {}) },
        redirect: 'manual',
        signal: AbortSignal.any([abort.signal, job.abort.signal]),
      });
      if (![200, 206, 416].includes(upstream.status)) {
        await upstream.body?.cancel();
        res.writeHead(502).end();
        return;
      }
      const headers = {};
      for (const key of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
        const value = upstream.headers.get(key);
        if (value) headers[key] = value;
      }
      res.writeHead(upstream.status, headers);
      if (upstream.body) await pipeline(Readable.fromWeb(upstream.body), res);
      else res.end();
    } catch {
      if (res.destroyed) return;
      if (res.headersSent) res.destroy();
      else res.writeHead(502).end();
    }
  }
}

module.exports = { Playback };
