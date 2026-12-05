// End-to-end browser verification for Video Lessons v2.0 (strict LearnHarness allowlist).
// Tests: playlist import, embedded player + follow-along highlight, timestamp click + position save,
// saved clips & notes, frame capture + image send to /api/chat, "Where you left off" resume banner,
// and cross-video search. Captures reader & home screenshots.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const dir = path.resolve(import.meta.dirname, '..');
const dist = path.join(dir, 'dist');
// Keep the browser test independent of Python and model downloads.
const whisperModule = require(path.join(dist, 'local-whisper.cjs'));
const createWhisperManager = whisperModule.createWhisperManager;
let whisperInstalled = false;
let transcriptionCount = 0;
whisperModule.createWhisperManager = options => {
  const manager = createWhisperManager(options);
  return {
    ...manager,
    getStatus: () => ({ ...manager.getStatus(), installed: whisperInstalled }),
    install: async () => { whisperInstalled = true; },
    transcribe: async () => {
      transcriptionCount += 1;
      return { device: 'cpu', language: 'en', durationSec: 4, cues: [{ startSec: 0, durSec: 2, text: 'A sample transcript.' }] };
    },
  };
};
const backend = require(path.join(dist, 'backend.cjs'));

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vles-e2e-root-'));
const dataDirectory = path.join(tempRoot, 'video-lessons', 'data');
const fakeLibrary = path.join(tempRoot, 'FakeLibrary');
fs.mkdirSync(path.join(fakeLibrary, 'Game AI'), { recursive: true });
const sampleRate = 8000;
const sampleBytes = 2 * sampleRate * 4;
const wav = Buffer.alloc(44 + sampleBytes);
wav.write('RIFF', 0);
wav.writeUInt32LE(wav.length - 8, 4);
wav.write('WAVEfmt ', 8);
wav.writeUInt32LE(16, 16);
wav.writeUInt16LE(1, 20); // PCM
wav.writeUInt16LE(1, 22); // Mono
wav.writeUInt32LE(sampleRate, 24);
wav.writeUInt32LE(2 * sampleRate, 28);
wav.writeUInt16LE(2, 32);
wav.writeUInt16LE(16, 34);
wav.write('data', 36);
wav.writeUInt32LE(sampleBytes, 40);
fs.writeFileSync(path.join(fakeLibrary, 'Game AI', 'Local clip.wav'), wav);
fs.mkdirSync(path.join(tempRoot, 'my-library', 'data'), { recursive: true });
fs.writeFileSync(path.join(tempRoot, 'my-library', 'data', 'settings.json'), JSON.stringify({ libraryDir: fakeLibrary }), 'utf8');

const handlers = {};
backend.activate({
  dataDirectory,
  signal: new AbortController().signal,
  learning: { listSessions: () => [{ id: 'c1', title: 'Video study' }] },
  events: { emit() {} },
  handle: (n, f) => { handlers[n] = f; },
  registerTools() {},
  registerInstructions() {},
});

const receivedChats = [];

const htmlPage = `<!doctype html><meta charset="utf-8"><title>vles</title>
<style>:root{--foreground:#ececec;--background:#191919;--border:#333;--muted-foreground:#9b9b9b;--muted:#262626;--primary:#ececec;--primary-foreground:#161616;--ring:#888;--destructive:#e2716d}
html,body{margin:0;height:100%;overflow:hidden;background:#191919;color:#ececec;font-family:system-ui,-apple-system,Segoe UI,sans-serif}</style>
<link rel="stylesheet" href="/api/plugins/video-lessons/assets/styles.css">
<div data-plugin-view-scroll="" style="height:100vh;overflow-y:auto;position:relative"><div id="view"></div></div>
<script type="module">
const { activate } = await import('/api/plugins/video-lessons/assets/main.js?revision=dev');
let mount;
const noop = () => () => {};
activate({
  manifest: { id: 'video-lessons' },
  registerView: v => { mount = v.mount; return () => {}; },
  registerAction: noop, placeAction: noop, onNotification: noop, onResync: noop, registerToolRenderer: noop, cleanup() {},
  app: { openSession(id) { window.__openedSession = id; }, openView() {}, openSettings() {} },
  call: async (operation, input) => {
    const r = await fetch('/api/plugins/video-lessons/call', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ operation, input }) });
    const body = await r.json();
    if (!r.ok) throw new Error(body.error);
    return body.result;
  },
});
mount(document.getElementById('view'), new AbortController().signal);
document.title = 'ready';
</script>`;

const mime = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.html': 'text/html; charset=utf-8' };
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const send = (st, body, type = 'application/json') => { res.writeHead(st, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body); };
  if (url.pathname === '/') return send(200, htmlPage, mime['.html']);
  if (url.pathname.startsWith('/api/plugins/video-lessons/assets/')) {
    const rel = decodeURIComponent(url.pathname.slice('/api/plugins/video-lessons/assets/'.length));
    const segs = rel.split('/').filter(Boolean);
    const allowed = (segs.length === 1 && (rel === 'main.js' || rel === 'styles.css')) || (segs.length > 1 && segs[0] === 'assets');
    if (!allowed) return send(404, '{"error":"not allowlisted"}');
    const file = path.join(dist, rel);
    return send(200, fs.readFileSync(file), mime[path.extname(file)] || 'application/octet-stream');
  }
  let raw = ''; for await (const c of req) raw += c;
  if (url.pathname === '/api/plugins/video-lessons/call') {
    const { operation, input } = JSON.parse(raw);
    try { return send(200, JSON.stringify({ result: (await handlers[operation](input)) ?? null })); }
    catch (e) { return send(500, JSON.stringify({ error: e.message })); }
  }
  if (url.pathname === '/api/chats' && req.method === 'POST') return send(200, JSON.stringify({ id: 'vchat1', title: 'Video' }));
  if (url.pathname === '/api/chat' && req.method === 'POST') {
    receivedChats.push(JSON.parse(raw));
    return send(200, JSON.stringify({ ok: true }));
  }
  send(404, '{"error":"unknown"}');
});

await new Promise(r => server.listen(0, '127.0.0.1', r));
const baseUrl = `http://127.0.0.1:${server.address().port}`;
const chromePath = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'vles-chrome-'));
const port = 9500 + Math.floor(Math.random() * 300);
const chrome = spawn(chromePath, ['--headless=new', '--disable-gpu', '--hide-scrollbars', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, '--window-size=1280,900', 'about:blank'], { stdio: 'ignore' });
const sleep = ms => new Promise(r => setTimeout(r, ms));

try {
  let target;
  for (let i = 0; i < 50 && !target; i += 1) {
    await sleep(200);
    try { target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find(e => e.type === 'page'); } catch {}
  }
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { socket.onopen = res; socket.onerror = rej; });
  let nextId = 1; const pending = new Map(); const errors = [];
  socket.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      const txt = m.params.args.map(a => a.value ?? a.description ?? '').join(' ');
      if (!txt.includes('youtube-nocookie')) errors.push(txt);
    }
  };
  const send = (method, params = {}) => new Promise(r => { const id = nextId++; pending.set(id, r); socket.send(JSON.stringify({ id, method, params })); });
  const evalJs = async expr => {
    const res = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true, userGesture: true });
    if (res.result?.exceptionDetails) throw new Error(res.result.exceptionDetails.exception?.description || res.result.exceptionDetails.text);
    return res.result?.result?.value;
  };
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.navigate', { url: `${baseUrl}/` });
  for (let i = 0; i < 50 && (await evalJs('document.title')) !== 'ready'; i += 1) await sleep(150);

  // Step A: Import playlist on Home view
  const plCheck = await evalJs(`(async () => {
    const wait = ms => new Promise(r => setTimeout(r, ms));
    for (let i = 0; i < 20 && !document.querySelector('.vles-add input'); i++) await wait(100);
    const input = document.querySelector('.vles-add input');
    input.value = 'https://www.youtube.com/playlist?list=PLZHQObOWTQDNU6R1_67000Dx_ZCJB-3pi';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('.vles-add button[type=submit]').click();
    for (let i = 0; i < 60 && !document.querySelector('.vles-pl-card'); i++) await wait(250);
    return { playlistCards: document.querySelectorAll('.vles-pl-card').length, playlistItems: document.querySelectorAll('.vles-pl-item').length };
  })()`);
  console.log('PLAYLIST CHECK:', plCheck);
  assert(plCheck.playlistCards === 1 && plCheck.playlistItems >= 5, 'Playlist imported and rendered');

  // Step B: Open YouTube video with chapters, click timestamp, save a clip, capture frame & send image!
  const readerCheck = await evalJs(`(async () => {
    const wait = ms => new Promise(r => setTimeout(r, ms));
    const input = document.querySelector('.vles-add input');
    input.value = 'https://www.youtube.com/watch?v=CZvfuNfdc1M';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('.vles-add button[type=submit]').click();
    for (let i = 0; i < 60 && !document.querySelector('.vles-seg'); i++) await wait(250);

    const hasIframe = Boolean(document.querySelector('iframe.vles-yt-frame[src*="youtube-nocookie.com/embed/CZvfuNfdc1M"]'));
    const chCount = document.querySelectorAll('.vles-ch-item').length;
    const segs = [...document.querySelectorAll('.vles-seg')];
    // Click 5th segment timestamp -> marks active & saves position
    segs[4].querySelector('.vles-ts').click();
    await wait(150);
    const activeHighlighted = segs[4].classList.contains('is-playing-seg');

    // Select text inside 5th segment -> save a clip
    const range = document.createRange();
    const pNode = segs[4].querySelector('.vles-seg-text');
    range.selectNodeContents(pNode);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    document.querySelector('.vles-transcript').dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    await wait(150);
    const noteIn = document.querySelector('.vles-clip-note-in');
    noteIn.value = 'Key concept for AI';
    const saveClipBtn = [...document.querySelectorAll('.vles-quote-controls button')].find(b => b.textContent.includes('Save clip'));
    saveClipBtn.click();
    for (let i = 0; i < 20 && !document.querySelector('.vles-clip-card'); i++) await wait(150);
    const clipCount = document.querySelectorAll('.vles-clip-card').length;

    // Capture frame (uses storyboard or HD ffmpeg)
    const capBtn = [...document.querySelectorAll('.vles-askrow button')].find(b => b.textContent.includes('Capture frame'));
    capBtn.click();
    for (let i = 0; i < 60 && document.querySelector('.vles-frame-preview')?.hidden; i++) await wait(250);
    const frameSrc = document.querySelector('.vles-frame-thumb')?.src || '';
    const frameVisible = !document.querySelector('.vles-frame-preview')?.hidden && frameSrc.startsWith('data:image/png;base64,');

    return { hasIframe, chCount, segCount: segs.length, activeHighlighted, clipCount, frameVisible };
  })()`);
  console.log('READER CHECK:', readerCheck);
  assert(readerCheck.hasIframe, 'Embedded youtube-nocookie iframe rendered');
  assert(readerCheck.chCount >= 5 && readerCheck.segCount >= 20, 'Chapters & segments rendered');
  assert(readerCheck.activeHighlighted, 'Clicking timestamp highlighted active segment');
  assert(readerCheck.clipCount === 1, 'Saved clip rendered in Clips sidebar');
  assert(readerCheck.frameVisible, 'Captured frame PNG preview rendered');


  // Step C: Submit Ask with attached frame image -> verify /api/chat received PNG image
  await evalJs(`(async () => {
    const wait = ms => new Promise(r => setTimeout(r, ms));
    const q = document.querySelector('.vles-askrow .vles-input');
    q.value = 'Explain this slide';
    document.querySelector('.vles-ask button[type=submit]').click();
    for (let i = 0; i < 30 && !window.__openedSession; i++) await wait(100);
  })()`);
  assert(receivedChats.length === 1 && receivedChats[0].input.images && receivedChats[0].input.images[0].mimeType === 'image/png', 'Sent captured frame image directly to /api/chat');

  // Step D: Navigate back to Home -> verify "Where you left off" banner & cross-video search
  const homeCheck = await evalJs(`(async () => {
    const wait = ms => new Promise(r => setTimeout(r, ms));
    const backBtn = [...document.querySelectorAll('.vles-rbar button')].find(b => b.textContent.includes('Videos'));
    backBtn.click();
    for (let i = 0; i < 30 && !document.querySelector('.vles-resume'); i++) await wait(150);
    const resumeText = document.querySelector('.vles-resume')?.textContent || '';
    const sIn = document.querySelector('.vles-home-search input');
    sIn.value = 'behavior tree';
    sIn.dispatchEvent(new Event('input', { bubbles: true }));
    for (let i = 0; i < 30 && !document.querySelector('.vles-hit-row'); i++) await wait(150);
    const hitCount = document.querySelectorAll('.vles-hit-row').length;
    return { resumeText, hitCount };
  })()`);
  console.log('HOME CHECK:', homeCheck);
  assert(homeCheck.resumeText.includes('Where you left off'), 'Resume banner visible on Home');
  assert(homeCheck.hitCount >= 2, 'Cross-video search returned clickable hits');

  // Open a file from Library and verify playback before any Whisper setup.
  const localCheck = await evalJs(`(async () => {
    const wait = ms => new Promise(r => setTimeout(r, ms));
    const search = document.querySelector('.vles-home-search input');
    search.value = '';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    const findLibrary = () => [...document.querySelectorAll('.vles-section')].find(section =>
      section.querySelector('h2')?.textContent.includes('Local videos in your Library'));
    for (let i = 0; i < 30 && !findLibrary(); i++) await wait(100);
    const library = findLibrary();
    library.querySelector('.vles-sec-row button').click();
    const row = [...document.querySelectorAll('.vles-row')].find(el => el.querySelector('.vles-title')?.textContent === 'Local clip');
    row.querySelector('button').click();
    for (let i = 0; i < 30 && !document.querySelector('.vles-local-audio')?.duration; i++) await wait(100);
    const media = document.querySelector('.vles-local-audio');
    const offer = document.querySelector('.vles-transcript .vles-offer');
    const install = offer.querySelector('button').textContent;
    await media.play();
    offer.querySelector('button').click();
    for (let i = 0; i < 30 && offer.querySelector('button').textContent !== 'Transcribe with Whisper'; i++) await wait(100);
    offer.querySelector('button').click();
    for (let i = 0; i < 30 && !document.querySelector('.vles-transcript .vles-seg'); i++) await wait(100);
    const samePlayer = document.querySelector('.vles-local-audio') === media && !media.paused;
    const transcript = document.querySelector('.vles-seg-text')?.textContent;
    media.pause();
    return { duration: media.duration, played: media.currentTime > 0, samePlayer, install, transcript };
  })()`);
  assert.deepStrictEqual(localCheck, {
    duration: 4, played: true, samePlayer: true, install: 'Install Whisper', transcript: 'A sample transcript.',
  });
  assert.strictEqual(transcriptionCount, 1, 'Only the explicit action started transcription');
  const local = handlers.state().videos.find(v => v.source === 'file');
  const reopened = (await handlers['video-fetch']({ url: local.filePath })).video;
  assert.strictEqual(reopened.videoId, local.videoId);
  assert.strictEqual(reopened.segments[0].text, 'A sample transcript.');


  assert.strictEqual(errors.length, 0, `Errors: ${errors.join(' | ')}`);
  socket.close();
  console.log('ALL VIDEO LESSONS V2 BROWSER E2E PASSED');
} finally {
  chrome.kill();
  server.close();
  await sleep(400);
  try { fs.rmSync(profile, { recursive: true, force: true }); fs.rmSync(tempRoot, { recursive: true, force: true }); } catch {}
}
