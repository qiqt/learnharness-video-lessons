// Comprehensive backend tests for Video Lessons v2.0:
// YouTube URL & playlist parsing, live transcript & chapter fetching, playlists,
// playback position memory, clips CRUD, cross-video search, frame capture,
// Library Markdown filing (in isolated temp folder), and agent tools.
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const yt = require('../dist/youtube.cjs');
const backend = require('../dist/backend.cjs');

(async () => {
  // 1. URL & playlist parsing
  assert.strictEqual(yt.extractVideoId('https://www.youtube.com/watch?v=CZvfuNfdc1M&t=42s'), 'CZvfuNfdc1M');
  assert.strictEqual(yt.extractVideoId('https://youtu.be/CZvfuNfdc1M?si=abc'), 'CZvfuNfdc1M');
  assert.strictEqual(yt.extractVideoId('https://www.youtube.com/shorts/CZvfuNfdc1M'), 'CZvfuNfdc1M');
  assert.strictEqual(yt.extractVideoId('CZvfuNfdc1M'), 'CZvfuNfdc1M');
  assert.strictEqual(yt.extractVideoId('https://example.com/nope'), null);
  assert.strictEqual(yt.extractPlaylistId('https://www.youtube.com/playlist?list=PLZHQObOWTQDNU6R1_67000Dx_ZCJB-3pi'), 'PLZHQObOWTQDNU6R1_67000Dx_ZCJB-3pi');

  // 2. Isolated fake plugins tree so Library subject filing writes only to temp dir
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vles-test-root-'));
  const dataDirectory = path.join(tempRoot, 'video-lessons', 'data');
  const fakeLibraryRoot = path.join(tempRoot, 'FakeLibrary');
  fs.mkdirSync(path.join(fakeLibraryRoot, 'Game AI'), { recursive: true });
  fs.mkdirSync(path.join(tempRoot, 'my-library', 'data'), { recursive: true });
  fs.writeFileSync(path.join(tempRoot, 'my-library', 'data', 'settings.json'), JSON.stringify({ libraryDir: fakeLibraryRoot }), 'utf8');

  const handlers = {};
  let tools;
  const controller = new AbortController();
  backend.activate({
    dataDirectory,
    signal: controller.signal,
    learning: { listSessions: () => [{ id: 'chat-7', title: 'AI Frameworks' }] },
    events: { emit() {} },
    handle: (name, fn) => { handlers[name] = fn; },
    registerTools: c => { tools = c; },
    registerInstructions() {},
  });

  // 3. Fetch real YouTube video with chapters & transcript
  const fetchedRes = await handlers['video-fetch']({ url: 'https://www.youtube.com/watch?v=CZvfuNfdc1M' });
  assert.strictEqual(fetchedRes.kind, 'video');
  assert.strictEqual(fetchedRes.video.videoId, 'CZvfuNfdc1M');
  assert(fetchedRes.video.chapters.length >= 5, 'parsed video chapters');
  assert(fetchedRes.video.segments.length >= 20, 'parsed transcript segments');

  // 4. Fetch real YouTube playlist
  const plRes = await handlers['video-fetch']({ url: 'https://www.youtube.com/playlist?list=PLZHQObOWTQDNU6R1_67000Dx_ZCJB-3pi' });
  assert.strictEqual(plRes.kind, 'playlist');
  assert(plRes.playlist.items.length >= 5, 'parsed playlist videos');

  // 5. Playback position persistence & Resume ("Where you left off")
  handlers['lesson-started']({ videoId: 'CZvfuNfdc1M', chatId: 'chat-7' });
  const posRes = handlers['video-position']({ videoId: 'CZvfuNfdc1M', lastSec: 125, watched: false });
  assert.strictEqual(posRes.saved, 125);
  const state = handlers.state();
  assert.strictEqual(state.videos.length, 1);
  assert.strictEqual(state.videos[0].chatId, 'chat-7');
  assert.strictEqual(state.videos[0].lastSec, 125);
  assert(state.lastOpened && state.lastOpened.videoId === 'CZvfuNfdc1M' && state.lastOpened.lastSec === 125, 'lastOpened persisted');
  assert.strictEqual(state.playlists.length, 1);
  assert(state.librarySubjects.includes('Game AI'), 'library subjects discovered');

  // 6. Clips & Notes CRUD
  const clip = handlers['clip-add']({
    videoId: 'CZvfuNfdc1M',
    startSec: 90,
    endSec: 112,
    text: 'Behavior trees give modular control flow.',
    note: 'Compare with utility AI',
    color: 'green',
  });
  assert(clip.id && clip.color === 'green');
  const updatedClip = handlers['clip-update']({ videoId: 'CZvfuNfdc1M', id: clip.id, note: 'Updated note' });
  assert.strictEqual(updatedClip.note, 'Updated note');
  const opened = handlers['video-open']({ videoId: 'CZvfuNfdc1M' });
  assert.strictEqual(opened.chatTitle, 'AI Frameworks');
  assert.strictEqual(opened.clips.length, 1);
  assert.strictEqual(opened.clips[0].note, 'Updated note');

  // 7. Cross-video search RPC
  const cross = handlers['videos-search']({ query: 'behavior tree' });
  assert(cross.total >= 2 && cross.hits.length >= 2, 'cross-video search found matches');

  // 8. Frame capture (HD ffmpeg or YouTube storyboard fallback)
  const frame = await handlers['video-frame']({ videoId: 'CZvfuNfdc1M', sec: 120 });
  assert(frame && (frame.kind === 'png' || frame.kind === 'storyboard') && frame.data.length > 500, 'video-frame returned image data');

  // 9. Save Markdown copy to Library subject
  const filed = handlers['video-save-to-library']({ videoId: 'CZvfuNfdc1M', subject: 'Game AI' });
  assert(fs.existsSync(filed.savedPath), 'Markdown copy written to Library subject');
  const mdText = fs.readFileSync(filed.savedPath, 'utf8');
  assert(mdText.includes('## Saved Clips & Notes') && mdText.includes('Updated note') && mdText.includes('## Transcript'), 'Markdown copy has clips + transcript');

  // 10. Agent tools: video_list, video_transcript (outline includes clips + chapter), video_search (single + all)
  const T = Object.fromEntries(tools.create({ chatId: 'chat-7', agent: 'teacher' }).map(t => [t.name, t]));
  const listRes = await T.video_list.execute('1', {}, controller.signal);
  assert(listRes.content[0].text.includes('CZvfuNfdc1M') && listRes.content[0].text.includes('playlists/courses'));

  const outRes = await T.video_transcript.execute('2', { video: 'CZvfuNfdc1M', outline: true }, controller.signal);
  assert(outRes.content[0].text.includes('Chapters:') && outRes.content[0].text.includes('Updated note'));

  const chRes = await T.video_transcript.execute('3', { video: 'CZvfuNfdc1M', chapter: 4 }, controller.signal);
  assert(chRes.content[0].text.includes('Chapter 4'));

  const searchAllRes = await T.video_search.execute('4', { query: 'behavior tree' }, controller.signal);
  assert(searchAllRes.details.count >= 2, 'agent video_search across all videos found matches');

  // 11. Delete clip, playlist & video
  handlers['clip-delete']({ videoId: 'CZvfuNfdc1M', id: clip.id });
  assert.strictEqual(handlers['video-open']({ videoId: 'CZvfuNfdc1M' }).clips.length, 0);
  handlers['playlist-remove']({ playlistId: plRes.playlist.playlistId });
  assert.strictEqual(handlers.state().playlists.length, 0);
  handlers['video-remove']({ videoId: 'CZvfuNfdc1M' });
  assert.strictEqual(handlers.state().videos.length, 0);

  // Opening a local file does not create the Whisper environment.
  const filePath = path.join(fakeLibraryRoot, 'Game AI', 'Local clip.mp4');
  const mediaBytes = Buffer.from('local media test bytes');
  fs.writeFileSync(filePath, mediaBytes);
  assert.strictEqual(handlers.state().localLibraryVideos[0].filePath, filePath);
  const local = (await handlers['video-fetch']({ url: `"${filePath}"` })).video;
  assert.strictEqual(local.filePath, filePath);
  assert.deepStrictEqual(local.segments, []);
  assert.strictEqual(handlers.state().localLibraryVideos.length, 0);
  assert(!fs.existsSync(path.join(dataDirectory, 'whisper')));
  const media = handlers['local-media-data']({ videoId: local.videoId });
  assert.strictEqual(media.mimeType, 'video/mp4');
  assert.deepStrictEqual(Buffer.from(media.data, 'base64'), mediaBytes);
  handlers['video-position']({ videoId: local.videoId, lastSec: 8, durationSec: 22.5 });
  assert.strictEqual((await handlers['video-fetch']({ url: filePath })).video.videoId, local.videoId);
  const localReader = handlers['video-open']({ videoId: local.videoId });
  assert.strictEqual(localReader.lastSec, 8);
  assert.strictEqual(localReader.durationSec, 22.5);
  const localOutline = await T.video_transcript.execute('5', { video: local.videoId, outline: true }, controller.signal);
  assert.match(localOutline.content[0].text, /no transcript yet/);
  await assert.rejects(T.video_transcript.execute('6', { video: local.videoId }, controller.signal), /no transcript yet/);
  await assert.rejects(handlers['video-transcribe']({ filePath }), /not installed/);

  controller.abort();
  fs.rmSync(tempRoot, { recursive: true, force: true });
  console.log('ALL VIDEO LESSONS V2 TESTS PASSED');
})().catch(e => { console.error('VIDEO TEST FAILED', e); process.exit(1); });
