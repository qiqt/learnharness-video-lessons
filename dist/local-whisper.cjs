'use strict';
// Manages the Whisper environment and transcription jobs.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { randomUUID } = require('node:crypto');
const { spawn, spawnSync } = require('child_process');

function findSystemPython() {
  const candidates = process.platform === 'win32'
    ? [['py', ['-3']], ['python', []], ['python3', []]]
    : [['python3', []], ['python', []]];
  for (const [cmd, prefix] of candidates) {
    try {
      const res = spawnSync(cmd, [...prefix, '-c', 'import sys; print(sys.version_info.major, sys.version_info.minor)'], {
        encoding: 'utf8', timeout: 4000, windowsHide: true,
      });
      if (res.status === 0 && res.stdout) {
        const [maj, min] = res.stdout.trim().split(/\s+/).map(Number);
        if (maj === 3 && min >= 10) return { cmd, prefix, version: `${maj}.${min}` };
      }
    } catch { /* try next */ }
  }
  return null;
}

function detectNvidiaGpu() {
  try {
    const res = spawnSync('nvidia-smi', ['--query-gpu=name', '--format=csv,noheader'], {
      encoding: 'utf8', timeout: 3000, windowsHide: true,
    });
    if (res.status === 0 && res.stdout && res.stdout.trim()) return res.stdout.trim().split(/\r?\n/)[0].trim();
  } catch { /* no NVIDIA GPU */ }
  return null;
}

function findFfmpeg() {
  try {
    const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
    const res = spawnSync(cmd, ['ffmpeg'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
    if (res.status === 0 && res.stdout && res.stdout.trim()) return res.stdout.trim().split(/\r?\n/)[0].trim();
  } catch { /* not installed */ }
  return null;
}

function runCommand(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], ...opts });
    let stderr = '';
    child.stdout.resume();
    child.stderr.on('data', d => { stderr = (stderr + d.toString()).slice(-1200); });
    child.on('error', reject);
    child.on('close', code => {
      if (opts.signal?.aborted) reject(new Error('Installation cancelled.'));
      else if (code === 0) resolve();
      else reject(new Error(`${path.basename(cmd)} failed (${code}): ${stderr.trim() || 'unknown error'}`));
    });
  });
}

function createWhisperManager({ dataDirectory, workerScript, signal }) {
  const baseDir = path.join(dataDirectory, 'whisper');
  const venvDir = path.join(baseDir, 'venv');
  const modelsDir = path.join(baseDir, 'models');
  const readyMarker = path.join(baseDir, 'ready.json');
  const venvPython = process.platform === 'win32'
    ? path.join(venvDir, 'Scripts', 'python.exe')
    : path.join(venvDir, 'bin', 'python');
  const venvYtDlp = process.platform === 'win32'
    ? path.join(venvDir, 'Scripts', 'yt-dlp.exe')
    : path.join(venvDir, 'bin', 'yt-dlp');

  let installing = false;
  let stage = '';
  let progress = 0;
  let lastError = null;
  let installPromise = null;
  let activeJob = null; // { title, stage, progress }
  let gpuName = undefined;
  let ffmpegPath = undefined;

  const getGpuName = () => { if (gpuName === undefined) gpuName = detectNvidiaGpu(); return gpuName; };
  const getFfmpeg = () => { if (ffmpegPath === undefined) ffmpegPath = findFfmpeg(); return ffmpegPath; };
  const readMarker = () => { try { return JSON.parse(fs.readFileSync(readyMarker, 'utf8')); } catch { return null; } };
  const isInstalled = () => fs.existsSync(venvPython) && fs.existsSync(readyMarker);

  const getStatus = () => {
    const marker = readMarker();
    return {
      installed: isInstalled(),
      installing,
      stage,
      progress,
      error: lastError,
      gpuName: getGpuName(),
      gpuEnabled: Boolean(isInstalled() && marker && marker.cuda),
      hasFfmpeg: Boolean(getFfmpeg()),
      activeJob,
    };
  };

  const runInstall = (onUpdate, setup) => {
    if (activeJob) throw new Error('Wait for the current transcription to finish.');
    installing = true;
    lastError = null;
    const setStage = (label, pct) => {
      stage = label;
      progress = pct;
      if (onUpdate) onUpdate(getStatus());
    };

    installPromise = (async () => {
      try {
        await setup(setStage);
      } catch (err) {
        lastError = err && err.message ? err.message : String(err);
        stage = '';
        throw err;
      } finally {
        installing = false;
        if (onUpdate) onUpdate(getStatus());
      }
    })();
    return installPromise;
  };

  const install = onUpdate => {
    if (isInstalled()) return Promise.resolve();
    if (installing) return installPromise;
    return runInstall(onUpdate, async setStage => {
      setStage('Checking Python…', 5);
      const py = findSystemPython();
      if (!py) throw new Error('Python 3.10 or newer is required. Install Python from python.org, then click Install again.');

      fs.mkdirSync(modelsDir, { recursive: true });
      if (!fs.existsSync(venvPython)) {
        setStage(`Creating a Python ${py.version} environment…`, 15);
        await runCommand(py.cmd, [...py.prefix, '-m', 'venv', venvDir], { signal });
      }

      setStage('Installing Whisper and yt-dlp…', 35);
      await runCommand(venvPython, ['-m', 'pip', 'install', '--upgrade', '--no-input', 'faster-whisper', 'yt-dlp'], { signal });
      setStage('Checking the installation…', 90);
      await runCommand(venvPython, ['-c', 'import faster_whisper, yt_dlp'], { signal });
      fs.writeFileSync(readyMarker, JSON.stringify({ version: 1, cuda: false, installedAt: new Date().toISOString() }), 'utf8');
      setStage('Ready (CPU)', 100);
    });
  };

  const installGpu = onUpdate => {
    if (!isInstalled()) throw new Error('Install Whisper before enabling GPU support.');
    const marker = readMarker();
    if (marker?.cuda) return Promise.resolve();
    if (installing) return installPromise;
    const name = getGpuName();
    if (!name) throw new Error('Whisper GPU support requires an NVIDIA GPU and driver.');
    return runInstall(onUpdate, async setStage => {
      setStage('Downloading and installing NVIDIA CUDA libraries…', 20);
      await runCommand(venvPython, ['-m', 'pip', 'install', '--upgrade', '--no-input', 'nvidia-cublas-cu12', 'nvidia-cudnn-cu12'], { signal });
      setStage('Checking the NVIDIA GPU…', 90);
      await runCommand(venvPython, [workerScript, '--check-cuda'], { signal });
      const temp = `${readyMarker}.tmp`;
      fs.writeFileSync(temp, JSON.stringify({ ...marker, cuda: true, gpuName: name }), 'utf8');
      fs.renameSync(temp, readyMarker);
      setStage('Ready (GPU)', 100);
    });
  };

  const transcribe = async ({ source, target, title, lang, modelSize = 'small', onUpdate }) => {
    if (activeJob) throw new Error('Wait for the current transcription to finish.');
    if (installing) throw new Error('Wait for Whisper setup to finish.');
    if (!isInstalled()) throw new Error('Local Whisper is not installed yet. Click "Install local Whisper" first.');
    const cfgPath = path.join(os.tmpdir(), `vles-whisper-${process.pid}-${randomUUID()}.json`);
    const marker = readMarker();
    fs.writeFileSync(cfgPath, JSON.stringify({
      modelsDir,
      modelSize,
      device: marker && marker.cuda ? 'cuda' : 'cpu',
      lang: lang || null,
      source,
      target,
    }), 'utf8');

    activeJob = { title: title || path.basename(target), stage: 'Starting Whisper…', progress: 5 };
    try {
      if (onUpdate) onUpdate(getStatus());
      return await new Promise((resolve, reject) => {
        const proc = spawn(venvPython, ['-u', workerScript, cfgPath], {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1' },
        });
        let buf = '';
        let stderr = '';
        let result = null;
        let workerErr = null;

        const onAbort = () => { try { proc.kill(); } catch { /* ignore */ } };
        if (signal) {
          if (signal.aborted) { onAbort(); reject(new Error('Cancelled')); return; }
          signal.addEventListener('abort', onAbort, { once: true });
        }

        proc.stderr.on('data', d => { stderr = (stderr + d.toString()).slice(-1200); });
        proc.stdout.on('data', chunk => {
          buf += chunk.toString('utf8');
          for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            try {
              const msg = JSON.parse(line);
              if (msg.done) result = msg;
              else if (msg.error) workerErr = msg.error;
              else if (msg.stage) {
                activeJob = { title: activeJob.title, stage: msg.stage, progress: msg.progress || activeJob.progress };
                if (onUpdate) onUpdate(getStatus());
              }
            } catch { /* ignore non-JSON log lines */ }
          }
        });
        proc.on('error', err => {
          if (signal) signal.removeEventListener('abort', onAbort);
          reject(err);
        });
        proc.on('close', code => {
          if (signal) signal.removeEventListener('abort', onAbort);
          if (signal?.aborted) reject(new Error('Transcription cancelled.'));
          else if (code === 0 && result) resolve(result);
          else reject(new Error(workerErr || `Whisper failed (${code}): ${stderr.trim() || 'unknown error'}`));
        });
      });
    } finally {
      activeJob = null;
      if (onUpdate) onUpdate(getStatus());
      try { fs.unlinkSync(cfgPath); } catch { /* ignore */ }
    }
  };

  /** Extract one PNG frame with FFmpeg. */
  const extractHdFrame = async ({ filePath, youtubeUrl, sec }) => {
    const ffmpeg = getFfmpeg();
    if (!ffmpeg) return null;
    let inputUrl = filePath;
    if (!inputUrl && youtubeUrl && fs.existsSync(venvYtDlp)) {
      const res = spawnSync(venvYtDlp, [
        '-g', '--no-playlist', '--no-warnings',
        '-f', 'best[height<=720][ext=mp4]/bestvideo[height<=720][ext=mp4]/best[height<=720]/best',
        youtubeUrl,
      ], { encoding: 'utf8', timeout: 15000, windowsHide: true });
      if (res.status === 0 && res.stdout && res.stdout.trim()) {
        inputUrl = res.stdout.trim().split(/\r?\n/)[0].trim();
      }
    }
    if (!inputUrl) return null;

    return new Promise(resolve => {
      const args = [
        '-hide_banner', '-loglevel', 'error',
        '-ss', String(Math.max(0, Number(sec) || 0)),
        '-i', inputUrl,
        '-frames:v', '1',
        '-vf', "scale='min(1280,iw)':-1",
        '-f', 'image2pipe',
        '-vcodec', 'png',
        'pipe:1',
      ];
      const proc = spawn(ffmpeg, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      const chunks = [];
      proc.stdout.on('data', c => chunks.push(c));
      proc.stderr.resume();
      const timer = setTimeout(() => { try { proc.kill(); } catch { /* ignore */ } resolve(null); }, 18000);
      proc.on('error', () => { clearTimeout(timer); resolve(null); });
      proc.on('close', code => {
        clearTimeout(timer);
        const buf = Buffer.concat(chunks);
        if (code === 0 && buf.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
          resolve({ kind: 'png', sec: Math.floor(sec), mimeType: 'image/png', data: buf.toString('base64') });
        } else {
          resolve(null);
        }
      });
    });
  };

  return { getStatus, isInstalled, install, installGpu, transcribe, extractHdFrame };
}

module.exports = { createWhisperManager };
