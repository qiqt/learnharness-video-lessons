'use strict';
// Packs a clean, portable zip of the Video Lessons plugin (dist/ + README.md only).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const root = __dirname;
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'dist', 'manifest.json'), 'utf8'));
const outZip = path.resolve(process.argv[2] || path.join(root, `video-lessons-v${manifest.version}.zip`));
const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vles-pack-'));
const pluginCopy = path.join(stageRoot, 'video-lessons');

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name === 'data' || entry.name === '__pycache__' || entry.name.startsWith('.') || entry.name.endsWith('.pyc')) continue;
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDir(s, d);
    else if (entry.isFile()) fs.copyFileSync(s, d);
  }
}

try {
  copyDir(path.join(root, 'dist'), path.join(pluginCopy, 'dist'));
  if (fs.existsSync(path.join(root, 'README.md'))) fs.copyFileSync(path.join(root, 'README.md'), path.join(pluginCopy, 'README.md'));
  if (fs.existsSync(outZip)) fs.unlinkSync(outZip);
  const ps = spawnSync('powershell', [
    '-NoProfile', '-Command',
    `Compress-Archive -Path '${pluginCopy.replace(/'/g, "''")}' -DestinationPath '${outZip.replace(/'/g, "''")}' -Force`,
  ], { encoding: 'utf8' });
  if (ps.status !== 0) throw new Error(ps.stderr || 'Compress-Archive failed');
  console.log(`Packed ${outZip} (${(fs.statSync(outZip).size / 1024).toFixed(1)} KB)`);
} finally {
  fs.rmSync(stageRoot, { recursive: true, force: true });
}
