'use strict';

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { test } = require('node:test');

test('Whisper installs on CPU first and enables CUDA only on request', async t => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'vles-whisper-test-'));
  t.after(() => fs.rmSync(dataDirectory, { recursive: true, force: true }));
  const calls = [];
  let canUseCuda = false;
  t.mock.method(childProcess, 'spawnSync', command => ({
    status: 0,
    stdout: command === 'nvidia-smi' ? 'GeForce test GPU\n' : '3 12\n',
  }));
  t.mock.method(childProcess, 'spawn', (_command, args) => {
    calls.push(args);
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    const config = args[0] === '-u' ? JSON.parse(fs.readFileSync(args[2], 'utf8')) : null;
    queueMicrotask(() => {
      if (config) child.stdout.end(JSON.stringify({ done: true, device: config.device }) + '\n');
      child.emit('close', args.includes('--check-cuda') && !canUseCuda ? 1 : 0);
    });
    return child;
  });

  const { createWhisperManager } = require('../dist/local-whisper.cjs');
  const whisper = createWhisperManager({ dataDirectory, workerScript: 'whisper-worker.py' });
  const binDir = process.platform === 'win32' ? 'Scripts' : 'bin';
  const python = path.join(dataDirectory, 'whisper', 'venv', binDir, process.platform === 'win32' ? 'python.exe' : 'python');
  fs.mkdirSync(path.dirname(python), { recursive: true });
  fs.writeFileSync(python, '');

  assert.throws(() => whisper.installGpu(), /Install Whisper before/);
  const setup = whisper.install();
  assert.strictEqual(whisper.install(), setup);
  await setup;
  assert.equal(whisper.getStatus().installed, true);
  assert.equal(whisper.getStatus().gpuEnabled, false);
  assert.deepEqual(calls[0], ['-m', 'pip', 'install', '--upgrade', '--no-input', 'faster-whisper', 'yt-dlp']);
  assert.equal(calls.length, 2);

  const media = { source: 'file', target: 'sample.mp4' };
  const brokenGpu = whisper.installGpu();
  await assert.rejects(whisper.transcribe(media), /Wait for Whisper setup/);
  await assert.rejects(brokenGpu, /failed/);
  assert.equal(whisper.getStatus().gpuEnabled, false);
  assert.equal((await whisper.transcribe(media)).device, 'cpu');

  canUseCuda = true;
  await whisper.installGpu();
  assert(calls.some(args => args.includes('nvidia-cublas-cu12') && args.includes('nvidia-cudnn-cu12')));
  assert.equal((await whisper.transcribe(media)).device, 'cuda');
  assert.equal(whisper.getStatus().gpuEnabled, true);
  const count = calls.length;
  await whisper.install();
  await whisper.installGpu();
  assert.equal(calls.length, count);
  const reopened = createWhisperManager({ dataDirectory, workerScript: 'whisper-worker.py' });
  assert.equal(reopened.getStatus().gpuEnabled, true);
});
