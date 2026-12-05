'use strict';
// Video storage, transcription and lesson tools.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const {
  extractVideoId,
  extractPlaylistId,
  formatTimestamp,
  buildSegments,
  fetchStoryboardFrameInfo,
  fetchYouTubePlaylist,
  fetchYouTubeVideo,
} = require('./youtube.cjs');
const { createWhisperManager } = require('./local-whisper.cjs');

const READ_CAP = 22000;
const LOCAL_MEDIA_EXT = new Set(['.mp4', '.mkv', '.webm', '.mov', '.m4v', '.mp3', '.wav', '.m4a', '.ogg']);
const CLIP_COLORS = new Set(['yellow', 'green', 'blue', 'pink']);
const MEDIA_RANGE_CAP = 2 * 1024 * 1024;
const NO_LOCAL_TRANSCRIPT = 'This file has no transcript yet. Open it in Video Lessons and choose Transcribe with Whisper.';

const shortId = value => crypto.createHash('sha1').update(String(value)).digest('hex').slice(0, 10);
const now = () => new Date().toISOString();

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 6)}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 1), 'utf8');
  fs.renameSync(temp, file);
}
function openExternally(target) {
  const cmd = process.platform === 'win32' ? 'explorer.exe' : (process.platform === 'darwin' ? 'open' : 'xdg-open');
  const child = spawn(cmd, [target], { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => {});
  child.unref();
}
function safeFileName(name) {
  return String(name || 'video').replace(/[<>:"/\\|?*\x00-\x1F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 110) || 'video';
}
function walkMedia(dir, out = [], depth = 0) {
  if (depth > 5 || out.length >= 200) return out;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name === 'Text') continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walkMedia(full, out, depth + 1);
    else if (e.isFile() && LOCAL_MEDIA_EXT.has(path.extname(e.name).toLowerCase())) out.push(full);
  }
  return out;
}
function mediaMime(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return {
    '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mkv': 'video/x-matroska',
    '.mov': 'video/quicktime', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg',
  }[ext] || 'application/octet-stream';
}

exports.activate = ctx => {
  const indexFile = path.join(ctx.dataDirectory, 'videos.json');
  const playlistsFile = path.join(ctx.dataDirectory, 'playlists.json');
  const clipsFile = path.join(ctx.dataDirectory, 'clips.json');
  const readerStateFile = path.join(ctx.dataDirectory, 'reader-state.json');
  const transcriptsDir = path.join(ctx.dataDirectory, 'transcripts');

  const libraryDataDir = path.resolve(ctx.dataDirectory, '..', '..', 'my-library', 'data');
  const libraryInboxFile = path.join(libraryDataDir, 'inbox.json');
  const librarySettingsFile = path.join(libraryDataDir, 'settings.json');
  const defaultLibraryDir = path.join(os.homedir(), 'Documents', 'Learning Library');

  const whisper = createWhisperManager({
    dataDirectory: ctx.dataDirectory,
    workerScript: path.join(__dirname, 'whisper-worker.py'),
    signal: ctx.signal,
  });

  const getLibraryDir = () => {
    const s = readJson(librarySettingsFile, null);
    return (s && s.libraryDir && fs.existsSync(s.libraryDir)) ? s.libraryDir : defaultLibraryDir;
  };
  const getLibrarySubjects = () => {
    const root = getLibraryDir();
    try {
      return fs.readdirSync(root, { withFileTypes: true })
        .filter(d => d.isDirectory() && !d.name.startsWith('.'))
        .map(d => d.name)
        .sort((a, b) => a.localeCompare(b));
    } catch { return []; }
  };

  const getIndex = () => { const d = readJson(indexFile, {}); return d && typeof d === 'object' ? d : {}; };
  const saveIndex = idx => writeJson(indexFile, idx);
  const getPlaylists = () => { const d = readJson(playlistsFile, {}); return d && typeof d === 'object' ? d : {}; };
  const savePlaylists = p => writeJson(playlistsFile, p);
  const getClips = () => { const d = readJson(clipsFile, {}); return d && typeof d === 'object' ? d : {}; };
  const saveClips = c => writeJson(clipsFile, c);
  const getReaderState = () => { const d = readJson(readerStateFile, {}); return d && typeof d === 'object' ? d : {}; };
  const transcriptPath = videoId => path.join(transcriptsDir, `${videoId}.json`);
  const readTranscript = videoId => readJson(transcriptPath(videoId), null);
  const changed = () => { try { ctx.events.emit('changed'); } catch { /* expired */ } };
  const guard = signal => { if (signal?.aborted || ctx.signal?.aborted) throw new Error('Video tool cancelled'); };
  const reply = (text, details) => ({ content: [{ type: 'text', text }], details });

  const readLibraryInboxVideos = () => {
    const list = readJson(libraryInboxFile, []);
    if (!Array.isArray(list)) return [];
    const out = [];
    for (const entry of list) {
      if (!entry || entry.status === 'done' || !entry.value) continue;
      const vid = extractVideoId(entry.value);
      if (!vid) continue;
      out.push({
        videoId: vid,
        title: entry.title || entry.value,
        url: entry.value,
        from: entry.from || 'Library Inbox',
        inboxId: entry.id,
        status: entry.status,
      });
    }
    return out;
  };

  const readLibraryLocalVideos = savedFilePaths => {
    const root = getLibraryDir();
    if (!fs.existsSync(root)) return [];
    const files = walkMedia(root);
    return files
      .filter(f => !savedFilePaths.has(f.toLowerCase()))
      .map(f => {
        const rel = path.relative(root, f).split(path.sep);
        const subject = rel[0] || '';
        const sizeMb = (() => { try { return +(fs.statSync(f).size / (1024 * 1024)).toFixed(1); } catch { return 0; } })();
        return {
          id: `loc_${shortId(f.toLowerCase())}`,
          filePath: f,
          title: path.basename(f, path.extname(f)),
          subject,
          ext: path.extname(f).slice(1).toLowerCase(),
          sizeMb,
        };
      });
  };

  const upsertVideo = (videoData, existingRow) => {
    fs.mkdirSync(transcriptsDir, { recursive: true });
    writeJson(transcriptPath(videoData.videoId), videoData);
    const idx = getIndex();
    const prev = existingRow || idx[videoData.videoId] || {};
    idx[videoData.videoId] = {
      videoId: videoData.videoId,
      source: videoData.source || 'youtube',
      url: videoData.url || '',
      filePath: videoData.filePath || prev.filePath || null,
      title: videoData.title,
      channel: videoData.channel || '',
      durationSec: videoData.durationSec || prev.durationSec || 0,
      thumbnail: videoData.thumbnail || '',
      chaptersCount: (videoData.chapters || []).length,
      segmentsCount: (videoData.segments || []).length,
      language: videoData.language || (videoData.source === 'file' ? null : { code: 'en', name: 'English', auto: false }),
      availableLanguages: videoData.availableLanguages || [],
      transcribedBy: videoData.transcribedBy || (videoData.source === 'file' ? '' : 'youtube'),
      fetchedAt: videoData.fetchedAt || now(),
      lastSec: typeof prev.lastSec === 'number' ? prev.lastSec : 0,
      watched: Boolean(prev.watched),
      lastAt: now(),
      lastChatId: prev.lastChatId,
      sessions: prev.sessions || {},
    };
    saveIndex(idx);
    changed();
    return idx[videoData.videoId];
  };

  const resolveVideoId = input => {
    const raw = String(input || '').trim();
    if (!raw) return null;
    if (/^loc_[a-f0-9]{10}$/.test(raw)) return raw;
    const ytId = extractVideoId(raw);
    if (ytId) return ytId;
    const idx = getIndex();
    if (idx[raw]) return raw;
    const lower = raw.toLowerCase();
    const match = Object.values(idx).find(v => v.title.toLowerCase() === lower || (v.filePath && v.filePath.toLowerCase() === lower));
    return match ? match.videoId : null;
  };

  const localVideoDetails = filePath => {
    if (!fs.statSync(filePath, { throwIfNoEntry: false })?.isFile()) throw new Error(`File not found: ${filePath}`);
    const videoId = `loc_${shortId(filePath.toLowerCase())}`;
    const saved = getIndex()[videoId];
    return {
      source: 'file',
      videoId,
      filePath,
      title: saved?.title || path.basename(filePath, path.extname(filePath)),
      channel: saved?.channel || path.basename(path.dirname(filePath)),
      durationSec: saved?.durationSec || 0,
    };
  };

  const ensureVideo = async (urlOrId, options = {}) => {
    const raw = String(urlOrId || '').trim();
    const existingId = resolveVideoId(raw);
    if (existingId && existingId.startsWith('loc_')) {
      const existing = readTranscript(existingId);
      if (existing) return existing;
      throw new Error('Local video not found.');
    }
    const videoId = extractVideoId(raw);
    if (!videoId) throw new Error('Pass a valid YouTube URL, 11-character video ID, or saved local video ID.');
    const existing = readTranscript(videoId);
    const wantRefresh = Boolean(options.refresh) || (options.lang && existing && existing.language && existing.language.code !== options.lang);
    if (existing && !wantRefresh) return existing;

    const fetched = await fetchYouTubeVideo(videoId, { lang: options.lang, allowNoCaptions: true, signal: options.signal });
    if (fetched.noCaptions) {
      if (options.autoWhisper && whisper.isInstalled()) {
        return transcribeWithWhisper({ source: 'youtube', target: fetched.url, metadata: fetched, lang: options.lang });
      }
      const err = new Error(`"${fetched.title}" has no YouTube captions. ${whisper.isInstalled() ? 'Click "Transcribe with Whisper" to transcribe it locally.' : 'Install local Whisper to transcribe captionless videos.'}`);
      err.noCaptions = true;
      err.metadata = fetched;
      throw err;
    }
    upsertVideo(fetched);
    return fetched;
  };

  const transcribeWithWhisper = async ({ source, target, metadata, lang, modelSize }) => {
    let meta = metadata || null;
    let videoId;
    if (source === 'youtube') {
      videoId = extractVideoId(target);
      if (!videoId) throw new Error('Invalid YouTube URL for Whisper transcription.');
      if (!meta) {
        try { meta = await fetchYouTubeVideo(videoId, { allowNoCaptions: true, signal: ctx.signal }); } catch { /* ok */ }
      }
    } else {
      target = String(target || '').trim().replace(/^"(.*)"$/, '$1');
      meta = localVideoDetails(target);
      videoId = meta.videoId;
    }

    const res = await whisper.transcribe({
      source,
      target,
      title: (meta && meta.title) || path.basename(target),
      lang: lang || undefined,
      modelSize: modelSize || 'small',
      onUpdate: () => changed(),
    });

    const chapters = (meta && meta.chapters) || [];
    const segments = buildSegments(res.cues || [], chapters);
    if (!segments.length) throw new Error('Whisper detected no speech in this video.');

    const videoData = {
      source,
      videoId,
      url: source === 'youtube' ? `https://www.youtube.com/watch?v=${videoId}` : '',
      filePath: source === 'file' ? target : null,
      title: (meta && meta.title) || path.basename(target, path.extname(target)),
      channel: (meta && meta.channel) || (source === 'file' ? path.basename(path.dirname(target)) : ''),
      durationSec: (meta && meta.durationSec) || res.durationSec || 0,
      thumbnail: (meta && meta.thumbnail) || '',
      storyboardSpec: (meta && meta.storyboardSpec) || '',
      description: (meta && meta.description) || '',
      chapters,
      language: { code: res.language || 'en', name: `${(res.language || 'en').toUpperCase()} (Whisper ${res.device.toUpperCase()})`, auto: true },
      availableLanguages: (meta && meta.availableLanguages) || [],
      transcribedBy: `whisper-${res.device}`,
      segments,
      cuesCount: (res.cues || []).length,
      fetchedAt: now(),
    };
    upsertVideo(videoData);
    return videoData;
  };

  const recordLesson = (videoId, chatId) => {
    if (!chatId || !/^[A-Za-z0-9_-]+$/.test(chatId)) return;
    const idx = getIndex();
    const row = idx[videoId];
    if (!row) return;
    row.sessions = row.sessions || {};
    row.lastChatId = chatId;
    row.lastAt = now();
    row.sessions[chatId] = { lastAt: row.lastAt };
    saveIndex(idx);
    changed();
  };

  const findPlaylistContext = videoId => {
    const playlists = getPlaylists();
    for (const pl of Object.values(playlists)) {
      const at = (pl.items || []).findIndex(x => x.videoId === videoId);
      if (at >= 0) {
        return {
          playlistId: pl.playlistId,
          playlistTitle: pl.title,
          index: at + 1,
          total: pl.items.length,
          prevVideo: at > 0 ? pl.items[at - 1] : null,
          nextVideo: at + 1 < pl.items.length ? pl.items[at + 1] : null,
        };
      }
    }
    return null;
  };

  const formatVideoOutline = v => {
    const clips = getClips()[v.videoId] || [];
    const lines = [
      `Video: "${v.title}" by ${v.channel || 'Unknown'} (${formatTimestamp(v.durationSec)})`,
      `${v.url ? `URL: ${v.url} | ` : ''}ID: [${v.videoId}] | Language: ${v.language?.name || 'Unknown'} | Segments: ${v.segments.length}`,
    ];
    if (!v.segments.length && v.source === 'file') {
      lines.push('', NO_LOCAL_TRANSCRIPT);
    } else if (v.chapters && v.chapters.length) {
      lines.push('', 'Chapters:');
      for (const ch of v.chapters) {
        lines.push(`- Chapter ${ch.index} [${formatTimestamp(ch.startSec)}–${formatTimestamp(ch.endSec)}]: ${ch.title}`);
      }
    } else {
      lines.push('', 'No chapters listed. Use fromSec/toSec or fromSegment to read chunks.');
    }
    if (clips.length) {
      lines.push('', `Learner's saved clips/notes (${clips.length}):`);
      for (const c of clips.slice(0, 15)) {
        lines.push(`- [${formatTimestamp(c.startSec)}] "${c.text.slice(0, 140)}"${c.note ? ` — Note: ${c.note}` : ''}`);
      }
    }
    return lines.join('\n');
  };

  // Agent tools (prober, teacher, practice)
  const makeTools = context => [{
    name: 'video_list',
    label: 'List saved videos',
    description: "List videos, playlists, and saved clips in Video Lessons, plus YouTube videos waiting in the learner's Library Inbox.",
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', maxLength: 200, description: 'Optional filter words from video title, channel, or playlist.' },
      },
      additionalProperties: false,
    },
    execute: async (_id, input, signal) => {
      guard(signal);
      const q = String((input && input.query) || '').trim().toLowerCase();
      const idx = getIndex();
      const clips = getClips();
      const saved = Object.values(idx)
        .filter(v => !q || `${v.title} ${v.channel}`.toLowerCase().includes(q))
        .sort((a, b) => (b.lastAt || b.fetchedAt || '').localeCompare(a.lastAt || a.fetchedAt || ''));
      const savedIds = new Set(Object.keys(idx));
      const inbox = readLibraryInboxVideos().filter(v => !savedIds.has(v.videoId) && (!q || v.title.toLowerCase().includes(q)));
      const playlists = Object.values(getPlaylists()).filter(p => !q || p.title.toLowerCase().includes(q));

      const lines = [];
      if (saved.length) {
        lines.push('Saved videos:');
        for (const v of saved.slice(0, 30)) {
          const cCount = (clips[v.videoId] || []).length;
          const extras = [];
          if (v.durationSec) extras.push(formatTimestamp(v.durationSec));
          if (!v.segmentsCount) extras.push('No transcript yet');
          if (v.chaptersCount) extras.push(`${v.chaptersCount} chapters`);
          if (cCount) extras.push(`${cCount} clips`);
          if (v.lastSec > 0) extras.push(`at ${formatTimestamp(v.lastSec)}`);
          lines.push(`- [${v.videoId}] ${v.title} — ${v.channel}${extras.length ? ` (${extras.join(', ')})` : ''}`);
        }
      }
      if (playlists.length) {
        if (lines.length) lines.push('');
        lines.push('Saved playlists/courses:');
        for (const p of playlists.slice(0, 10)) {
          lines.push(`- ${p.title} (${p.items.length} videos)`);
        }
      }
      if (inbox.length) {
        if (lines.length) lines.push('');
        lines.push('YouTube videos in Library Inbox (call video_transcript with the ID or URL to fetch):');
        for (const v of inbox.slice(0, 20)) lines.push(`- [${v.videoId}] ${v.title} — ${v.url}`);
      }
      if (!lines.length) lines.push('No saved videos found yet. Pass any YouTube URL directly to video_transcript to fetch it.');
      return reply(lines.join('\n'), { summary: `Listed ${saved.length} saved video${saved.length === 1 ? '' : 's'}`, count: saved.length + inbox.length });
    },
  }, {
    name: 'video_transcript',
    label: 'Read video transcript',
    description: "Fetch (if needed) and read the timestamped transcript, chapters, and learner's saved clips for a YouTube video or locally transcribed video. Accepts a YouTube URL, video ID, or local video ID (loc_...).",
    parameters: {
      type: 'object',
      properties: {
        video: { type: 'string', maxLength: 400, description: 'YouTube URL, 11-character video ID, or local video ID.' },
        outline: { type: 'boolean', description: 'Return metadata, chapters, and saved clips without the full transcript.' },
        chapter: { type: 'integer', minimum: 1, description: 'Read a specific 1-based chapter number.' },
        fromSec: { type: 'integer', minimum: 0, description: 'Start reading from this timestamp (in seconds).' },
        toSec: { type: 'integer', minimum: 1, description: 'Stop reading after this timestamp (in seconds).' },
        fromSegment: { type: 'integer', minimum: 1, description: 'Start reading from this 1-based segment index.' },
        lang: { type: 'string', maxLength: 16, description: 'Optional preferred caption language code, e.g. "en" or "ru".' },
      },
      required: ['video'],
      additionalProperties: false,
    },
    execute: async (_id, input, signal) => {
      guard(signal);
      const v = await ensureVideo(input.video, { lang: input.lang, autoWhisper: true, signal });
      guard(signal);
      if (context && context.chatId) recordLesson(v.videoId, context.chatId);

      if (input.outline) {
        return reply(formatVideoOutline(v), { summary: `Video outline: ${v.title}`, title: v.title, videoId: v.videoId });
      }
      if (!v.segments.length && v.source === 'file') throw new Error(NO_LOCAL_TRANSCRIPT);

      let segs = v.segments;
      let scopeLabel = 'full transcript';
      if (Number.isInteger(input.chapter)) {
        const ch = v.chapters.find(c => c.index === input.chapter);
        if (!ch) throw new Error(`"${v.title}" has ${v.chapters.length} chapter(s); chapter ${input.chapter} does not exist.`);
        segs = v.segments.filter(s => s.chapterIndex === ch.index || (s.startSec >= ch.startSec && s.startSec < ch.endSec));
        scopeLabel = `Chapter ${ch.index}: ${ch.title} (${formatTimestamp(ch.startSec)}–${formatTimestamp(ch.endSec)})`;
      } else if (Number.isInteger(input.fromSec) || Number.isInteger(input.toSec)) {
        const lo = Number.isInteger(input.fromSec) ? input.fromSec : 0;
        const hi = Number.isInteger(input.toSec) ? input.toSec : Infinity;
        segs = v.segments.filter(s => s.endSec >= lo && s.startSec <= hi);
        scopeLabel = `${formatTimestamp(lo)}–${Number.isFinite(hi) ? formatTimestamp(hi) : formatTimestamp(v.durationSec)}`;
      } else if (Number.isInteger(input.fromSegment)) {
        segs = v.segments.filter(s => s.index >= input.fromSegment);
        scopeLabel = `from segment ${input.fromSegment}`;
      }

      const chapterByIdx = new Map((v.chapters || []).map(c => [c.index, c]));
      const out = [];
      let used = 0;
      let lastSeg = null;
      let lastChapterShown = -1;
      for (const s of segs) {
        const chHeader = s.chapterIndex && s.chapterIndex !== lastChapterShown && chapterByIdx.has(s.chapterIndex)
          ? `\n## Chapter ${s.chapterIndex}: ${chapterByIdx.get(s.chapterIndex).title}\n`
          : '';
        const line = `${chHeader}[${formatTimestamp(s.startSec)}] ${s.text}`;
        if (out.length && used + line.length > READ_CAP) break;
        out.push(line);
        used += line.length;
        lastSeg = s;
        if (s.chapterIndex) lastChapterShown = s.chapterIndex;
      }
      if (!out.length) throw new Error(`No transcript segments matched that range in "${v.title}".`);
      const hasMore = lastSeg && segs[segs.length - 1].index > lastSeg.index;
      const tail = hasMore ? `\n\n(More remains — call video_transcript with fromSegment=${lastSeg.index + 1} to continue.)` : '\n\n(End of requested transcript.)';
      const header = `"${v.title}" by ${v.channel} (${formatTimestamp(v.durationSec)}, ${scopeLabel})\n${v.url ? `URL: ${v.url}\n` : ''}`;
      return reply(`${header}\n${out.join('\n\n')}${tail}`, {
        summary: `Read transcript: ${v.title} (${scopeLabel})`,
        title: v.title, videoId: v.videoId,
      });
    },
  }, {
    name: 'video_search',
    label: 'Search inside video transcripts',
    description: 'Find occurrences of a phrase inside one video transcript (or across ALL saved videos if video is omitted) and return matching timestamps and excerpts.',
    parameters: {
      type: 'object',
      properties: {
        video: { type: 'string', maxLength: 400, description: 'Optional YouTube URL or video ID. Omit to search across all saved videos.' },
        query: { type: 'string', minLength: 2, maxLength: 200, description: 'Case-insensitive phrase to find.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    execute: async (_id, input, signal) => {
      guard(signal);
      const needle = String(input.query || '').trim().toLowerCase();
      if (input.video) {
        const v = await ensureVideo(input.video, { signal });
        if (!v.segments.length && v.source === 'file') throw new Error(NO_LOCAL_TRANSCRIPT);
        const hits = [];
        let total = 0;
        for (const s of v.segments) {
          if (s.text.toLowerCase().includes(needle)) {
            total += 1;
            if (hits.length < 15) hits.push(`[${formatTimestamp(s.startSec)}] (segment ${s.index}) ${s.text}`);
          }
        }
        const text = total
          ? `"${input.query}" appears in ${total} segment${total === 1 ? '' : 's'} of "${v.title}":\n\n${hits.join('\n\n')}`
          : `"${input.query}" was not found in the transcript of "${v.title}".`;
        return reply(text, { summary: `Searched "${v.title}" for "${input.query}": ${total} hit${total === 1 ? '' : 's'}`, count: total });
      }

      const idx = getIndex();
      const hits = [];
      let total = 0;
      for (const row of Object.values(idx)) {
        const v = readTranscript(row.videoId);
        if (!v) continue;
        for (const s of v.segments || []) {
          if (s.text.toLowerCase().includes(needle)) {
            total += 1;
            if (hits.length < 20) hits.push(`[${v.videoId}] ${v.title} [${formatTimestamp(s.startSec)}]: ${s.text.slice(0, 220)}`);
          }
        }
      }
      const text = total
        ? `"${input.query}" appears in ${total} segment${total === 1 ? '' : 's'} across your saved videos:\n\n${hits.join('\n\n')}`
        : `"${input.query}" was not found in any saved video transcript.`;
      return reply(text, { summary: `Searched all videos for "${input.query}": ${total} hit${total === 1 ? '' : 's'}`, count: total });
    },
  }];

  ctx.registerTools({ agents: ['prober', 'teacher', 'practice'], create: makeTools });
  ctx.registerInstructions({
    agents: ['prober', 'teacher', 'practice'],
    text: [
      'The learner has a Video Lessons plugin with tools video_list, video_transcript, and video_search.',
      'Whenever the learner pastes a YouTube link, asks to be taught a YouTube video or local video transcript, or opens a video from their Library Inbox, call video_transcript to read its actual timestamped transcript and chapters instead of guessing from the title.',
      'Cite timestamps like [04:32] when referring to specific parts of a video.',
    ].join(' '),
  });

  // Frontend RPC handlers
  ctx.handle('state', () => {
    const idx = getIndex();
    const clipsAll = getClips();
    const readerState = getReaderState();
    const sessions = new Map();
    try { for (const s of ctx.learning.listSessions()) sessions.set(s.id, s.title || 'Untitled lesson'); } catch { /* none */ }

    const videos = Object.values(idx).map(v => {
      const lastChat = v.lastChatId && sessions.has(v.lastChatId)
        ? v.lastChatId
        : Object.keys(v.sessions || {}).filter(id => sessions.has(id)).sort((a, b) => v.sessions[b].lastAt.localeCompare(v.sessions[a].lastAt))[0];
      return {
        ...v,
        clipsCount: (clipsAll[v.videoId] || []).length,
        chatId: lastChat,
        chatTitle: lastChat ? sessions.get(lastChat) : undefined,
      };
    }).sort((a, b) => (b.lastAt || b.fetchedAt || '').localeCompare(a.lastAt || a.fetchedAt || ''));

    const savedIds = new Set(Object.keys(idx));
    const savedFilePaths = new Set(Object.values(idx).filter(v => v.filePath).map(v => v.filePath.toLowerCase()));
    const inboxVideos = readLibraryInboxVideos().filter(v => !savedIds.has(v.videoId));
    const localLibraryVideos = readLibraryLocalVideos(savedFilePaths);

    const playlists = Object.values(getPlaylists()).map(pl => ({
      ...pl,
      items: (pl.items || []).map(item => {
        const saved = idx[item.videoId];
        return {
          ...item,
          fetched: Boolean(saved),
          watched: Boolean(saved && saved.watched),
          lastSec: saved ? (saved.lastSec || 0) : 0,
        };
      }),
    })).sort((a, b) => (b.fetchedAt || '').localeCompare(a.fetchedAt || ''));

    let lastOpened = null;
    if (readerState.lastOpened && idx[readerState.lastOpened.videoId]) {
      const cur = idx[readerState.lastOpened.videoId];
      lastOpened = { ...readerState.lastOpened, title: cur.title, channel: cur.channel, durationSec: cur.durationSec, lastSec: cur.lastSec || 0 };
    }

    return {
      videos,
      playlists,
      inboxVideos,
      localLibraryVideos,
      lastOpened,
      whisper: whisper.getStatus(),
      librarySubjects: getLibrarySubjects(),
    };
  });

  ctx.handle('video-fetch', async input => {
    const raw = String((input && input.url) || '').trim();
    const lang = input && input.lang ? String(input.lang).trim() : undefined;
    const refresh = Boolean(input && input.refresh);
    const autoWhisper = Boolean(input && input.autoWhisper);

    const filePath = raw.replace(/^"(.*)"$/, '$1');
    if (path.isAbsolute(filePath)) {
      const local = localVideoDetails(filePath);
      const saved = readTranscript(local.videoId);
      if (saved) return { kind: 'video', video: saved };
      if (!LOCAL_MEDIA_EXT.has(path.extname(filePath).toLowerCase())) {
        throw new Error('Choose a supported video or audio file (MP4, MKV, WebM, MOV, M4V, MP3, WAV, M4A, or OGG).');
      }
      const video = { ...local, segments: [], chapters: [] };
      upsertVideo(video);
      return { kind: 'video', video };
    }

    // Detect if user pasted a playlist URL (without a specific video ID or explicit playlist mode)
    const plId = extractPlaylistId(raw);
    const vidId = extractVideoId(raw);
    if (plId && !vidId) {
      const pl = await fetchYouTubePlaylist(plId, ctx.signal);
      const all = getPlaylists();
      all[pl.playlistId] = pl;
      savePlaylists(all);
      changed();
      return { kind: 'playlist', playlist: pl };
    }

    try {
      const v = await ensureVideo(raw, { lang, refresh, autoWhisper, signal: ctx.signal });
      return { kind: 'video', video: v };
    } catch (err) {
      if (err && err.noCaptions) {
        return { kind: 'no-captions', metadata: err.metadata, message: err.message };
      }
      throw err;
    }
  });

  ctx.handle('video-transcribe', async input => {
    const source = input && input.filePath ? 'file' : 'youtube';
    const target = source === 'file' ? String(input.filePath) : String((input && input.url) || '');
    const lang = input && input.lang ? String(input.lang).trim() : undefined;
    const v = await transcribeWithWhisper({ source, target, lang });
    return v;
  });

  ctx.handle('playlist-fetch', async input => {
    const pl = await fetchYouTubePlaylist(String((input && input.url) || ''), ctx.signal);
    const all = getPlaylists();
    all[pl.playlistId] = pl;
    savePlaylists(all);
    changed();
    return pl;
  });

  ctx.handle('playlist-remove', input => {
    const id = String((input && input.playlistId) || '').trim();
    const all = getPlaylists();
    if (!all[id]) throw new Error('Playlist not found.');
    delete all[id];
    savePlaylists(all);
    changed();
    return { removed: 1 };
  });

  ctx.handle('video-open', input => {
    const videoId = resolveVideoId(input && input.videoId);
    if (!videoId) throw new Error('Invalid video ID.');
    const v = readTranscript(videoId);
    if (!v) throw new Error('Video not found. Open the video first.');
    const idx = getIndex();
    const row = idx[videoId] || {};
    const clips = (getClips()[videoId] || []).slice().sort((a, b) => a.startSec - b.startSec);
    let chatId, chatTitle;
    try {
      const sessions = new Map(ctx.learning.listSessions().map(s => [s.id, s.title || 'Untitled lesson']));
      const chats = Object.keys(row.sessions || {}).filter(id => sessions.has(id)).sort((a, b) => row.sessions[b].lastAt.localeCompare(row.sessions[a].lastAt));
      if (row.lastChatId && sessions.has(row.lastChatId)) { chatId = row.lastChatId; chatTitle = sessions.get(row.lastChatId); }
      else if (chats.length) { chatId = chats[0]; chatTitle = sessions.get(chats[0]); }
    } catch { /* ignore */ }
    return {
      ...v,
      durationSec: row.durationSec || v.durationSec,
      lastSec: typeof row.lastSec === 'number' ? row.lastSec : 0,
      watched: Boolean(row.watched),
      clips,
      chatId,
      chatTitle,
      playlistContext: findPlaylistContext(videoId),
      librarySubjects: getLibrarySubjects(),
      whisper: whisper.getStatus(),
    };
  });

  ctx.handle('video-position', input => {
    const videoId = resolveVideoId(input && input.videoId);
    if (!videoId) throw new Error('Invalid video ID.');
    const idx = getIndex();
    const row = idx[videoId];
    if (!row) throw new Error('Video not found.');
    const sec = Math.max(0, Math.floor(Number(input.lastSec) || 0));
    row.lastSec = sec;
    if (row.source === 'file' && Number.isFinite(input.durationSec) && input.durationSec > 0) {
      row.durationSec = input.durationSec;
    }
    if (typeof input.watched === 'boolean') row.watched = input.watched;
    row.lastAt = now();
    saveIndex(idx);
    const rs = getReaderState();
    rs.lastOpened = { videoId, title: row.title, lastSec: sec, durationSec: row.durationSec, at: row.lastAt };
    writeJson(readerStateFile, rs);
    return { saved: sec, watched: row.watched };
  });

  ctx.handle('video-frame', async input => {
    const videoId = resolveVideoId(input && input.videoId);
    if (!videoId) throw new Error('Invalid video ID.');
    const v = readTranscript(videoId);
    if (!v) throw new Error('Video not found.');
    const sec = Math.max(0, Number(input && input.sec) || 0);

    // Try FFmpeg before using a YouTube preview frame.
    const hd = await whisper.extractHdFrame({
      filePath: v.source === 'file' ? v.filePath : null,
      youtubeUrl: v.source !== 'file' ? v.url : null,
      sec,
    });
    if (hd) return hd;

    // Use a frame from the YouTube preview sheet.
    if (v.storyboardSpec) {
      return fetchStoryboardFrameInfo(v.storyboardSpec, sec, v.durationSec, ctx.signal);
    }
    throw new Error('Could not capture a frame for this video.');
  });

  ctx.handle('local-media-data', input => {
    const videoId = resolveVideoId(input && input.videoId);
    const v = videoId ? readTranscript(videoId) : null;
    if (!v || v.source !== 'file' || !v.filePath || !fs.existsSync(v.filePath)) throw new Error('Local video file not found.');
    const stat = fs.statSync(v.filePath);
    if (stat.size > 60 * 1024 * 1024) {
      return { tooLarge: true, size: stat.size, filePath: v.filePath, mimeType: mediaMime(v.filePath) };
    }
    const start = input.start ?? 0;
    const requestedLength = input.length ?? MEDIA_RANGE_CAP;
    if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(requestedLength) || requestedLength < 1) {
      throw new Error('Invalid byte range.');
    }
    const length = Math.min(MEDIA_RANGE_CAP, requestedLength);
    const fd = fs.openSync(v.filePath, 'r');
    try {
      const buf = Buffer.alloc(Math.min(length, Math.max(0, stat.size - start)));
      const read = buf.length ? fs.readSync(fd, buf, 0, buf.length, start) : 0;
      return { start, size: stat.size, mimeType: mediaMime(v.filePath), data: buf.subarray(0, read).toString('base64') };
    } finally { fs.closeSync(fd); }
  });

  // Clips / timestamped highlights & notes
  ctx.handle('clip-add', input => {
    const videoId = resolveVideoId(input && input.videoId);
    if (!videoId || !getIndex()[videoId]) throw new Error('Video not found.');
    const text = String((input && input.text) || '').trim();
    if (!text) throw new Error('Select text to save a clip.');
    const startSec = Math.max(0, Math.floor(Number(input.startSec) || 0));
    const endSec = Math.max(startSec, Math.floor(Number(input.endSec) || startSec));
    const color = CLIP_COLORS.has(input.color) ? input.color : 'yellow';
    const note = String((input && input.note) || '').trim().slice(0, 4000);
    const all = getClips();
    const list = Array.isArray(all[videoId]) ? all[videoId] : [];
    const entry = {
      id: shortId(`clip:${videoId}:${Date.now()}:${Math.random()}`),
      startSec, endSec, text: text.slice(0, 4000), note, color,
      createdAt: now(), updatedAt: now(),
    };
    list.push(entry);
    all[videoId] = list;
    saveClips(all);
    changed();
    return entry;
  });

  ctx.handle('clip-update', input => {
    const videoId = resolveVideoId(input && input.videoId);
    const all = getClips();
    const list = Array.isArray(all[videoId]) ? all[videoId] : [];
    const entry = list.find(c => c.id === (input && input.id));
    if (!entry) throw new Error('Clip not found.');
    if (typeof input.note === 'string') entry.note = input.note.trim().slice(0, 4000);
    if (CLIP_COLORS.has(input.color)) entry.color = input.color;
    entry.updatedAt = now();
    saveClips(all);
    changed();
    return entry;
  });

  ctx.handle('clip-delete', input => {
    const videoId = resolveVideoId(input && input.videoId);
    const all = getClips();
    const list = Array.isArray(all[videoId]) ? all[videoId] : [];
    const kept = list.filter(c => c.id !== (input && input.id));
    if (kept.length === list.length) throw new Error('Clip not found.');
    all[videoId] = kept;
    saveClips(all);
    changed();
    return { removed: 1 };
  });

  // Cross-video search
  ctx.handle('videos-search', input => {
    const q = String((input && input.query) || '').trim();
    if (q.length < 2) return { query: q, hits: [], total: 0 };
    const needle = q.toLowerCase();
    const idx = getIndex();
    const hits = [];
    let total = 0;
    for (const row of Object.values(idx)) {
      const v = readTranscript(row.videoId);
      if (!v) continue;
      for (const s of v.segments || []) {
        const at = s.text.toLowerCase().indexOf(needle);
        if (at < 0) continue;
        total += 1;
        if (hits.length < 80) {
          const start = Math.max(0, at - 60);
          const end = Math.min(s.text.length, at + needle.length + 100);
          hits.push({
            videoId: v.videoId,
            title: v.title,
            channel: v.channel,
            startSec: s.startSec,
            excerpt: s.text.slice(start, end),
          });
        }
      }
    }
    return { query: q, hits, total };
  });

  // Save clean Markdown copy of video + chapters + clips into a Library subject folder
  ctx.handle('video-save-to-library', input => {
    const videoId = resolveVideoId(input && input.videoId);
    const subject = String((input && input.subject) || '').trim();
    if (!videoId || !subject) throw new Error('Choose a subject folder first.');
    const subjects = getLibrarySubjects();
    if (!subjects.includes(subject)) throw new Error(`Subject folder "${subject}" was not found in your library.`);
    const v = readTranscript(videoId);
    if (!v) throw new Error('Video transcript not found.');
    const clips = (getClips()[videoId] || []).slice().sort((a, b) => a.startSec - b.startSec);

    const lines = [
      `# ${v.title}`,
      '',
      `- **Source:** ${v.url || v.filePath || 'Video'}`,
      `- **Channel:** ${v.channel || 'Unknown'}`,
      `- **Duration:** ${formatTimestamp(v.durationSec)}`,
      '',
    ];
    if (clips.length) {
      lines.push('## Saved Clips & Notes', '');
      for (const c of clips) {
        lines.push(`### [${formatTimestamp(c.startSec)}]`);
        lines.push(`> ${c.text.replace(/\n+/g, '\n> ')}`);
        if (c.note) lines.push('', `Note: ${c.note}`);
        lines.push('');
      }
    }
    lines.push('## Transcript', '');
    const chMap = new Map((v.chapters || []).map(c => [c.index, c]));
    let lastCh = -1;
    for (const s of v.segments || []) {
      if (s.chapterIndex && s.chapterIndex !== lastCh && chMap.has(s.chapterIndex)) {
        const ch = chMap.get(s.chapterIndex);
        lines.push(`### ${ch.index}. ${ch.title} (${formatTimestamp(ch.startSec)})`, '');
        lastCh = s.chapterIndex;
      }
      lines.push(`[${formatTimestamp(s.startSec)}] ${s.text}`, '');
    }

    const outDir = path.join(getLibraryDir(), subject, 'Video notes');
    fs.mkdirSync(outDir, { recursive: true });
    const outPath = path.join(outDir, `${safeFileName(v.title)}.md`);
    fs.writeFileSync(outPath, `${lines.join('\n')}\n`, 'utf8');
    return { savedPath: outPath, subject };
  });

  ctx.handle('whisper-status', () => whisper.getStatus());
  ctx.handle('whisper-install', () => {
    void whisper.install(changed).catch(() => {});
    return whisper.getStatus();
  });
  ctx.handle('whisper-enable-gpu', () => {
    void whisper.installGpu(changed).catch(() => {});
    return whisper.getStatus();
  });

  ctx.handle('video-remove', input => {
    const videoId = resolveVideoId(input && input.videoId);
    if (!videoId) throw new Error('Invalid video ID.');
    const idx = getIndex();
    if (!idx[videoId]) throw new Error('Video not found.');
    delete idx[videoId];
    saveIndex(idx);
    try { fs.unlinkSync(transcriptPath(videoId)); } catch { /* gone */ }
    changed();
    return { removed: 1 };
  });

  ctx.handle('lesson-started', input => {
    const videoId = resolveVideoId(input && input.videoId);
    const chatId = String((input && input.chatId) || '');
    if (!videoId || !/^[A-Za-z0-9_-]+$/.test(chatId)) throw new Error('Invalid video or lesson id.');
    recordLesson(videoId, chatId);
    return { linked: chatId };
  });

  ctx.handle('open-external', input => {
    const target = String((input && input.url) || '').trim();
    if (!target) throw new Error('Missing URL or path.');
    openExternally(target);
    return { opened: target };
  });
};
