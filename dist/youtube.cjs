'use strict';
// Reads video details, chapters and captions from YouTube.
// Uses YouTube's watch page + Innertube player endpoint, parses JSON3, timedtext XML v3,
// and classic transcript XML, extracts description chapters, and groups cues into clean
// timestamped segments.

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  mdash: '—', ndash: '–', hellip: '…', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
};

function decodeEntities(str) {
  if (!str || !str.includes('&')) return str || '';
  return str.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (full, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X'
        ? Number.parseInt(body.slice(2), 16)
        : Number.parseInt(body.slice(1), 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10FFFF) {
        try { return String.fromCodePoint(code); } catch { return ''; }
      }
      return '';
    }
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, body) ? NAMED_ENTITIES[body] : full;
  });
}

function extractVideoId(input) {
  const raw = String(input || '').trim();
  if (!raw) return null;
  if (/^[A-Za-z0-9_-]{11}$/.test(raw)) return raw;
  const urlMatch = /https?:\/\/\S+/i.exec(raw);
  const candidate = (urlMatch ? urlMatch[0] : raw).replace(/[),.;]+$/, '');
  try {
    const u = new URL(candidate);
    const host = u.hostname.replace(/^www\./i, '').toLowerCase();
    if (host === 'youtu.be') {
      const seg = u.pathname.split('/').filter(Boolean)[0];
      return seg && /^[A-Za-z0-9_-]{11}$/.test(seg) ? seg : null;
    }
    if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com' || host === 'youtube-nocookie.com') {
      const v = u.searchParams.get('v');
      if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) return v;
      const parts = u.pathname.split('/').filter(Boolean);
      if (parts.length >= 2 && ['shorts', 'live', 'embed', 'v'].includes(parts[0]) && /^[A-Za-z0-9_-]{11}$/.test(parts[1])) {
        return parts[1];
      }
    }
  } catch { /* not a valid URL */ }
  return null;
}

function extractPlaylistId(input) {
  const raw = String(input || '').trim();
  if (!raw) return null;
  if (/^(?:PL|UU|LL|OLAK5uy_)[A-Za-z0-9_-]{10,}$/.test(raw)) return raw;
  const urlMatch = /https?:\/\/\S+/i.exec(raw);
  const candidate = (urlMatch ? urlMatch[0] : raw).replace(/[),.;]+$/, '');
  try {
    const u = new URL(candidate);
    const host = u.hostname.replace(/^www\./i, '').toLowerCase();
    if (host.endsWith('youtube.com') || host === 'youtu.be') {
      const list = u.searchParams.get('list');
      if (list && /^[A-Za-z0-9_-]{10,}$/.test(list)) return list;
    }
  } catch { /* ignore */ }
  return null;
}

function parseStoryboardSpec(spec) {
  if (!spec || typeof spec !== 'string') return null;
  const parts = spec.split('|');
  if (parts.length < 2) return null;
  const baseUrl = parts[0];
  const levels = [];
  for (let i = 1; i < parts.length; i += 1) {
    const f = parts[i].split('#');
    if (f.length < 8) continue;
    const width = Number(f[0]), height = Number(f[1]), count = Number(f[2]);
    const cols = Number(f[3]), rows = Number(f[4]), intervalMs = Number(f[5]);
    const nameTemplate = f[6], sigh = f[7];
    if (width > 0 && height > 0 && cols > 0 && rows > 0) {
      levels.push({ level: i - 1, width, height, count, cols, rows, intervalMs, nameTemplate, sigh });
    }
  }
  if (!levels.length) return null;
  // Pick highest resolution level that has a positive interval (or last level).
  const best = levels.filter(l => l.intervalMs > 0).pop() || levels[levels.length - 1];
  return { baseUrl, ...best };
}

async function fetchStoryboardFrameInfo(spec, sec, durationSec, signal) {
  const sb = parseStoryboardSpec(spec);
  if (!sb) throw new Error('No storyboard preview frames are available for this video.');
  const intervalSec = sb.intervalMs > 0
    ? sb.intervalMs / 1000
    : (durationSec > 0 && sb.count > 1 ? durationSec / sb.count : 10);
  const frameIdx = Math.max(0, Math.min(Math.max(0, sb.count - 1), Math.floor(Math.max(0, sec) / Math.max(0.5, intervalSec))));
  const perSheet = sb.cols * sb.rows;
  const sheetIdx = Math.floor(frameIdx / perSheet);
  const inSheet = frameIdx % perSheet;
  const row = Math.floor(inSheet / sb.cols);
  const col = inSheet % sb.cols;
  const name = sb.nameTemplate.replace('$M', String(sheetIdx));
  let url = sb.baseUrl.replace('$L', String(sb.level)).replace('$N', name);
  const sep = url.includes('?') ? '&' : '?';
  if (sb.sigh && !url.includes('sigh=')) url += `${sep}sigh=${encodeURIComponent(sb.sigh)}`;
  const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT }, signal });
  if (!res.ok) throw new Error(`Could not fetch storyboard image (HTTP ${res.status}).`);
  const buf = Buffer.from(await res.arrayBuffer());
  const b64 = buf.toString('base64');
  return {
    kind: 'storyboard',
    sec: Math.floor(sec),
    mimeType: 'image/jpeg',
    data: b64,
    sheetBase64: b64,
    col, row, cols: sb.cols, rows: sb.rows,
    frameW: sb.width, frameH: sb.height,
    cropX: col * sb.width,
    cropY: row * sb.height,
    cropW: sb.width,
    cropH: sb.height,
  };
}

async function fetchYouTubePlaylist(urlOrId, signal) {
  const playlistId = extractPlaylistId(urlOrId);
  if (!playlistId) throw new Error('That does not look like a valid YouTube playlist URL or ID.');
  const plUrl = `https://www.youtube.com/playlist?list=${playlistId}`;
  const htmlRes = await fetch(plUrl, {
    headers: { 'Accept-Language': 'en-US,en;q=0.9,ru;q=0.8', 'User-Agent': USER_AGENT },
    signal,
  });
  if (!htmlRes.ok) throw new Error(`YouTube answered ${htmlRes.status} for that playlist.`);
  const html = await htmlRes.text();
  const keyMatch = /"INNERTUBE_API_KEY":"([^"]+)"/.exec(html);

  let data = extractBalancedJson(html, 'var ytInitialData =');
  if (keyMatch) {
    try {
      const bRes = await fetch(`https://www.youtube.com/youtubei/v1/browse?key=${encodeURIComponent(keyMatch[1])}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': USER_AGENT },
        body: JSON.stringify({
          context: { client: { clientName: 'WEB', clientVersion: '2.20250101.00.00', hl: 'en' } },
          browseId: `VL${playlistId}`,
        }),
        signal,
      });
      if (bRes.ok) data = await bRes.json();
    } catch { /* use page initial data */ }
  }
  if (!data) throw new Error('Could not read playlist data from YouTube.');

  let title = '';
  let channel = '';
  const items = [];
  const seen = new Set();

  const parseDurText = txt => {
    const m = /(\d{1,2}:\d{2}(?::\d{2})?)/.exec(String(txt || ''));
    return m ? (parseTimestampSec(m[1]) || 0) : 0;
  };

  const walk = node => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const x of node) walk(x); return; }

    if (!title && node.playlistMetadataRenderer && node.playlistMetadataRenderer.title) {
      title = String(node.playlistMetadataRenderer.title);
    }
    if (!title && node.playlistHeaderRenderer && node.playlistHeaderRenderer.title) {
      const t = node.playlistHeaderRenderer.title;
      title = t.simpleText || (Array.isArray(t.runs) ? t.runs.map(r => r.text).join('') : '');
    }
    if (!channel && node.playlistHeaderRenderer && node.playlistHeaderRenderer.ownerText) {
      const o = node.playlistHeaderRenderer.ownerText;
      channel = o.simpleText || (Array.isArray(o.runs) ? o.runs.map(r => r.text).join('') : '');
    }

    // Legacy playlistVideoRenderer
    if (node.playlistVideoRenderer && node.playlistVideoRenderer.videoId) {
      const r = node.playlistVideoRenderer;
      if (!seen.has(r.videoId)) {
        seen.add(r.videoId);
        const vt = r.title?.runs?.map(x => x.text).join('') || r.title?.simpleText || r.videoId;
        const ch = r.shortBylineText?.runs?.[0]?.text || channel;
        items.push({
          videoId: r.videoId,
          url: `https://www.youtube.com/watch?v=${r.videoId}`,
          title: vt,
          channel: ch,
          durationSec: Number(r.lengthSeconds) || parseDurText(r.lengthText?.simpleText),
          thumbnail: `https://i.ytimg.com/vi/${r.videoId}/hqdefault.jpg`,
        });
      }
      return;
    }

    // Modern 2025/2026 lockupViewModel
    if (node.lockupViewModel && node.lockupViewModel.contentId && /^[A-Za-z0-9_-]{11}$/.test(node.lockupViewModel.contentId)) {
      const l = node.lockupViewModel;
      const vid = l.contentId;
      if (!seen.has(vid)) {
        seen.add(vid);
        const meta = l.metadata?.lockupMetadataViewModel;
        const vt = meta?.title?.content || vid;
        const rows = meta?.metadata?.contentMetadataViewModel?.metadataRows || [];
        const ch = rows[0]?.metadataParts?.[0]?.text?.content || channel;
        let dur = 0;
        const overlays = l.contentImage?.thumbnailViewModel?.overlays || [];
        for (const ov of overlays) {
          const badges = ov?.thumbnailBottomOverlayViewModel?.badges || ov?.thumbnailOverlayBadgeViewModel?.thumbnailBadges || [];
          for (const b of badges) {
            const txt = b?.thumbnailBadgeViewModel?.text;
            if (txt) dur = parseDurText(txt);
          }
        }
        items.push({
          videoId: vid,
          url: `https://www.youtube.com/watch?v=${vid}`,
          title: vt,
          channel: ch,
          durationSec: dur,
          thumbnail: `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`,
        });
      }
      return;
    }

    for (const v of Object.values(node)) walk(v);
  };
  walk(data);

  if (!items.length) throw new Error('No videos were found in that YouTube playlist (it may be private or empty).');
  return {
    playlistId,
    url: plUrl,
    title: title || `Playlist ${playlistId}`,
    channel,
    items,
    fetchedAt: new Date().toISOString(),
  };
}

function formatTimestamp(totalSec) {
  const sec = Math.max(0, Math.floor(Number(totalSec) || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const pad = n => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

function parseTimestampSec(str) {
  const parts = String(str).trim().split(':').map(Number);
  if (parts.some(n => !Number.isInteger(n) || n < 0)) return null;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return null;
}

/** Parse chapter markers from a video description (e.g. "0:00 Intro", "04:32 - State Machines"). */
function parseChaptersFromDescription(description, durationSec) {
  if (!description) return [];
  const raw = [];
  for (const line of String(description).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // Matches "0:00 Title", "[0:00] Title", "0:00 - Title", or "Title 0:00"
    let m = /^[[(\s]*(\d{1,2}:\d{2}(?::\d{2})?)[\])\s]*[-–—|:•]*\s*(.+)$/.exec(trimmed);
    let tsStr = null;
    let title = null;
    if (m) {
      tsStr = m[1];
      title = m[2].trim();
    } else {
      m = /^(.+?)\s*[-–—|]*\s*[[(\s]*(\d{1,2}:\d{2}(?::\d{2})?)[\])\s]*$/.exec(trimmed);
      if (m && m[1].trim().length >= 2 && m[1].trim().length <= 120) {
        title = m[1].trim();
        tsStr = m[2];
      }
    }
    if (!tsStr || !title) continue;
    const sec = parseTimestampSec(tsStr);
    if (sec === null) continue;
    if (durationSec > 0 && sec > durationSec) continue;
    title = title.replace(/^[-–—|:•\s]+/, '').replace(/[-–—|:•\s]+$/, '').trim();
    if (!title || /^https?:\/\//i.test(title)) continue;
    raw.push({ startSec: sec, title: title.slice(0, 140) });
  }
  if (raw.length < 2) return [];
  // Keep strictly ascending chapters.
  const ordered = [];
  let last = -1;
  for (const ch of raw) {
    if (ch.startSec > last) {
      ordered.push(ch);
      last = ch.startSec;
    }
  }
  if (ordered.length < 2) return [];
  return ordered.map((ch, idx) => ({
    index: idx + 1,
    title: ch.title,
    startSec: ch.startSec,
    endSec: idx + 1 < ordered.length ? ordered[idx + 1].startSec : (durationSec || ch.startSec + 60),
  }));
}

/** Parse YouTube caption payload (JSON3, timedtext XML v3, or classic <text> XML). */
function parseCaptionPayload(raw) {
  const text = String(raw || '').trim();
  if (!text) return [];
  const cues = [];

  if (text.startsWith('{')) {
    const data = JSON.parse(text);
    for (const ev of data.events || []) {
      if (!ev || !Array.isArray(ev.segs)) continue;
      const body = ev.segs.map(s => (s && s.utf8) || '').join('').replace(/\s+/g, ' ').trim();
      if (!body) continue;
      cues.push({
        startSec: (Number(ev.tStartMs) || 0) / 1000,
        durSec: (Number(ev.dDurationMs) || 0) / 1000,
        text: decodeEntities(body),
      });
    }
    return cues;
  }

  // XML format 3: <p t="ms" d="ms"><s>word</s>...</p>
  if (text.includes('<p ')) {
    const pRe = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
    for (let m; (m = pRe.exec(text));) {
      const attrs = m[1];
      const tM = /\bt="(\d+)"/.exec(attrs);
      const dM = /\bd="(\d+)"/.exec(attrs);
      if (!tM) continue;
      const body = decodeEntities(m[2].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
      if (!body) continue;
      cues.push({
        startSec: Number(tM[1]) / 1000,
        durSec: dM ? Number(dM[1]) / 1000 : 2,
        text: body,
      });
    }
    if (cues.length) return cues;
  }

  // Classic XML: <text start="1.23" dur="4.56">...</text>
  const tRe = /<text\b([^>]*)>([\s\S]*?)<\/text>/gi;
  for (let m; (m = tRe.exec(text));) {
    const attrs = m[1];
    const sM = /\bstart="([\d.]+)"/.exec(attrs);
    const dM = /\bdur="([\d.]+)"/.exec(attrs);
    if (!sM) continue;
    const body = decodeEntities(m[2].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
    if (!body) continue;
    cues.push({
      startSec: Number(sM[1]),
      durSec: dM ? Number(dM[1]) : 2,
      text: body,
    });
  }
  return cues;
}

/** Group caption cues into paragraphs without crossing chapter boundaries. */
function buildSegments(cues, chapters) {
  if (!cues.length) return [];
  const chapterFor = sec => {
    if (!chapters.length) return 0;
    let found = 1;
    for (const ch of chapters) {
      if (sec >= ch.startSec - 0.5) found = ch.index;
      else break;
    }
    return found;
  };

  const segments = [];
  let cur = null;

  const flush = () => {
    if (!cur) return;
    const body = cur.parts.join(' ').replace(/\s+([.,!?;:])/g, '$1').replace(/\s{2,}/g, ' ').trim();
    if (body) {
      segments.push({
        index: segments.length + 1,
        startSec: Math.floor(cur.startSec),
        endSec: Math.ceil(cur.endSec),
        chapterIndex: cur.chapterIndex,
        text: body,
      });
    }
    cur = null;
  };

  for (const cue of cues) {
    const chIdx = chapterFor(cue.startSec);
    if (!cur) {
      cur = { startSec: cue.startSec, endSec: cue.startSec + cue.durSec, chapterIndex: chIdx, parts: [cue.text], chars: cue.text.length };
      continue;
    }
    const gap = cue.startSec - cur.endSec;
    const prevText = cur.parts[cur.parts.length - 1] || '';
    const endedSentence = /[.!?…]["'»”)]?$/.test(prevText);
    const shouldBreak = chIdx !== cur.chapterIndex
      || gap > 3.5
      || (cur.chars >= 260 && endedSentence)
      || cur.chars >= 420
      || (cue.startSec - cur.startSec >= 35 && cur.chars >= 160);

    if (shouldBreak) {
      flush();
      cur = { startSec: cue.startSec, endSec: cue.startSec + cue.durSec, chapterIndex: chIdx, parts: [cue.text], chars: cue.text.length };
    } else {
      cur.parts.push(cue.text);
      cur.chars += cue.text.length + 1;
      cur.endSec = Math.max(cur.endSec, cue.startSec + cue.durSec);
    }
  }
  flush();
  return segments;
}

function trackLabel(track) {
  if (track.name && track.name.simpleText) return track.name.simpleText;
  if (track.name && Array.isArray(track.name.runs)) return track.name.runs.map(r => r.text || '').join('');
  return track.languageCode || 'unknown';
}

function chooseTrack(tracks, preferredLang) {
  if (!tracks.length) return null;
  if (preferredLang) {
    const want = preferredLang.toLowerCase();
    const exact = tracks.find(t => (t.languageCode || '').toLowerCase() === want && t.kind !== 'asr')
      || tracks.find(t => (t.languageCode || '').toLowerCase() === want)
      || tracks.find(t => (t.languageCode || '').toLowerCase().startsWith(want));
    if (exact) return exact;
  }
  // Prefer manual captions over auto-generated; prefer English or Russian if multiple.
  const manual = tracks.filter(t => t.kind !== 'asr');
  const pool = manual.length ? manual : tracks;
  return pool.find(t => /^en\b/i.test(t.languageCode || ''))
    || pool.find(t => /^ru\b/i.test(t.languageCode || ''))
    || pool[0];
}

function extractBalancedJson(html, marker) {
  const idx = html.indexOf(marker);
  if (idx < 0) return null;
  const start = html.indexOf('{', idx + marker.length);
  if (start < 0) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < html.length; i += 1) {
    const ch = html[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
    } else {
      if (ch === '"') inStr = true;
      else if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          try { return JSON.parse(html.slice(start, i + 1)); } catch { return null; }
        }
      }
    }
  }
  return null;
}

async function fetchYouTubeVideo(urlOrId, options = {}) {
  const videoId = extractVideoId(urlOrId);
  if (!videoId) throw new Error('That does not look like a valid YouTube link or video ID.');

  const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;
  const htmlRes = await fetch(watchUrl, {
    headers: { 'Accept-Language': 'en-US,en;q=0.9,ru;q=0.8', 'User-Agent': USER_AGENT },
    signal: options.signal,
  });
  if (!htmlRes.ok) throw new Error(`YouTube answered ${htmlRes.status} for that video.`);
  const html = await htmlRes.text();

  const keyMatch = /"INNERTUBE_API_KEY":"([^"]+)"/.exec(html);
  let player = null;

  if (keyMatch) {
    try {
      const pRes = await fetch(`https://www.youtube.com/youtubei/v1/player?key=${encodeURIComponent(keyMatch[1])}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'com.google.android.youtube/20.10.38 (Linux; U; Android 14)' },
        body: JSON.stringify({
          context: { client: { clientName: 'ANDROID', clientVersion: '20.10.38', hl: 'en' } },
          videoId,
        }),
        signal: options.signal,
      });
      if (pRes.ok) player = await pRes.json();
    } catch { /* fall back to watch page player response */ }
  }

  const pagePlayer = extractBalancedJson(html, 'var ytInitialPlayerResponse =');
  if (!player || !(player.captions && player.captions.playerCaptionsTracklistRenderer)) {
    if (pagePlayer && pagePlayer.videoDetails) player = pagePlayer;
  }

  const vd = (player && player.videoDetails) || (pagePlayer && pagePlayer.videoDetails);
  if (!vd || !vd.title) {
    const statusReason = player && player.playabilityStatus && player.playabilityStatus.reason;
    throw new Error(statusReason ? `YouTube could not load this video: ${statusReason}` : 'Could not read video details from YouTube.');
  }

  const durationSec = Number(vd.lengthSeconds) || 0;
  const description = vd.shortDescription || '';
  const chapters = parseChaptersFromDescription(description, durationSec);
  const rawTracks = (player && player.captions && player.captions.playerCaptionsTracklistRenderer && player.captions.playerCaptionsTracklistRenderer.captionTracks) || [];

  const availableLanguages = [];
  const seenLang = new Set();
  for (const tr of rawTracks) {
    const code = tr.languageCode || '';
    const auto = tr.kind === 'asr';
    const key = `${code}|${auto ? 'asr' : 'man'}`;
    if (!code || seenLang.has(key)) continue;
    seenLang.add(key);
    availableLanguages.push({ code, name: trackLabel(tr), auto });
  }

  const storyboardSpec = (player && player.storyboards && player.storyboards.playerStoryboardSpecRenderer && player.storyboards.playerStoryboardSpecRenderer.spec)
    || (pagePlayer && pagePlayer.storyboards && pagePlayer.storyboards.playerStoryboardSpecRenderer && pagePlayer.storyboards.playerStoryboardSpecRenderer.spec)
    || '';
  const thumbs = (vd.thumbnail && Array.isArray(vd.thumbnail.thumbnails) && vd.thumbnail.thumbnails) || [];
  const thumbnail = thumbs.length ? thumbs[Math.min(thumbs.length - 1, 2)].url : `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;

  const chosen = chooseTrack(rawTracks, options.lang);
  if (!chosen || !chosen.baseUrl) {
    if (options.allowNoCaptions) {
      return {
        noCaptions: true,
        videoId, url: `https://www.youtube.com/watch?v=${videoId}`,
        title: vd.title, channel: vd.author || '', durationSec, thumbnail,
        description: description.slice(0, 8000), chapters, storyboardSpec,
        availableLanguages, fetchedAt: new Date().toISOString(),
      };
    }
    throw new Error(`"${vd.title}" has no YouTube captions available. You can transcribe it locally with Whisper!`);
  }

  const capUrl = chosen.baseUrl.includes('fmt=') ? chosen.baseUrl : `${chosen.baseUrl}&fmt=json3`;
  const capRes = await fetch(capUrl, { headers: { 'User-Agent': USER_AGENT }, signal: options.signal });
  if (!capRes.ok) throw new Error(`Could not download captions (HTTP ${capRes.status}).`);
  let capRaw = await capRes.text();
  if (!capRaw.trim() && chosen.baseUrl !== capUrl) {
    const retry = await fetch(chosen.baseUrl, { headers: { 'User-Agent': USER_AGENT }, signal: options.signal });
    if (retry.ok) capRaw = await retry.text();
  }

  const cues = parseCaptionPayload(capRaw);
  if (!cues.length) {
    if (options.allowNoCaptions) {
      return {
        noCaptions: true,
        videoId, url: `https://www.youtube.com/watch?v=${videoId}`,
        title: vd.title, channel: vd.author || '', durationSec, thumbnail,
        description: description.slice(0, 8000), chapters, storyboardSpec,
        availableLanguages, fetchedAt: new Date().toISOString(),
      };
    }
    throw new Error(`Captions for "${vd.title}" were empty or unreadable.`);
  }

  const segments = buildSegments(cues, chapters);

  return {
    source: 'youtube',
    videoId,
    url: `https://www.youtube.com/watch?v=${videoId}`,
    title: vd.title,
    channel: vd.author || '',
    durationSec,
    thumbnail,
    storyboardSpec,
    description: description.slice(0, 8000),
    chapters,
    language: { code: chosen.languageCode || 'en', name: trackLabel(chosen), auto: chosen.kind === 'asr' },
    availableLanguages,
    segments,
    cuesCount: cues.length,
    fetchedAt: new Date().toISOString(),
  };
}

module.exports = {
  extractVideoId,
  extractPlaylistId,
  formatTimestamp,
  parseChaptersFromDescription,
  parseCaptionPayload,
  parseStoryboardSpec,
  fetchStoryboardFrameInfo,
  fetchYouTubePlaylist,
  buildSegments,
  fetchYouTubeVideo,
};
