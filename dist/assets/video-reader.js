// Video player, transcript and clip controls.

const CLIP_COLORS = [
  { id: 'yellow', label: 'Yellow' },
  { id: 'green', label: 'Green' },
  { id: 'blue', label: 'Blue' },
  { id: 'pink', label: 'Pink' },
];
const AUDIO_EXTS = new Set(['.mp3', '.wav', '.m4a', '.ogg']);

const el = (doc, tag, className, text) => {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};
const errorText = err => (err && err.message ? err.message : String(err));
export const formatTs = totalSec => {
  const sec = Math.max(0, Math.floor(Number(totalSec) || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const pad = n => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
};

function findScrollHost(node) {
  if (!node) return null;
  const lhHost = node.closest && node.closest('[data-plugin-view-scroll]');
  if (lhHost) return lhHost;
  let cur = node.parentElement;
  while (cur && cur !== node.ownerDocument.documentElement) {
    const style = node.ownerDocument.defaultView.getComputedStyle(cur);
    if (/(auto|scroll)/.test(style.overflowY || '')) return cur;
    cur = cur.parentElement;
  }
  return null;
}

function base64ToUint8Array(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function cropImageViaCanvas(doc, dataUrl, sx, sy, sw, sh) {
  return new Promise((resolve, reject) => {
    const img = new doc.defaultView.Image();
    img.onload = () => {
      const cw = Math.max(1, Math.round(sw));
      const ch = Math.max(1, Math.round(sh));
      const canvas = doc.createElement('canvas');
      canvas.width = cw;
      canvas.height = ch;
      const g = canvas.getContext('2d');
      g.drawImage(img, Math.round(sx), Math.round(sy), cw, ch, 0, 0, cw, ch);
      const outUrl = canvas.toDataURL('image/png');
      resolve({ dataUrl: outUrl, base64: outUrl.split(',')[1] || '', width: cw, height: ch });
    };
    img.onerror = () => reject(new Error('Could not decode captured video frame.'));
    img.src = dataUrl;
  });
}

export function mountVideoReader({
  root,
  ctx,
  videoId,
  initialSec = null,
  signal,
  startLesson,
  sendToExistingLesson,
  exportToFlashcards,
  exportClipsToFlashcards,
  onOpenVideo,
  onLeave,
}) {
  const doc = root.ownerDocument;
  const win = doc.defaultView;
  const abort = new AbortController();
  const live = () => !signal.aborted && !abort.signal.aborted;
  const scrollHost = findScrollHost(root);

  const button = (label, onClick, className = 'vles-btn') => {
    const b = el(doc, 'button', className, label);
    b.type = 'button';
    b.addEventListener('click', ev => { ev.preventDefault(); ev.stopPropagation(); onClick(b, ev); });
    return b;
  };
  const actionButton = (label, busyLabel, run, className = 'vles-btn', onError) => button(label, async node => {
    if (node.disabled) return;
    node.disabled = true;
    node.textContent = busyLabel;
    try { await run(); } catch (err) { if (live()) (onError || fail)(err); }
    finally { if (node.isConnected) { node.disabled = false; node.textContent = label; } }
  }, className);

  root.className = 'vles vles-reading';
  root.replaceChildren();

  // Top sticky header
  const stickyHead = el(doc, 'div', 'vles-sticky-head');
  const bar = el(doc, 'div', 'vles-rbar');
  const titleEl = el(doc, 'div', 'vles-rtitle', 'Opening video…');
  const nav = el(doc, 'div', 'vles-rnav');
  const backBtn = button('← Videos', () => leave(), 'vles-btn');
  const playlistNav = el(doc, 'div', 'vles-pl-nav');
  playlistNav.hidden = true;
  bar.append(backBtn, playlistNav, titleEl, nav);
  stickyHead.append(bar);

  const status = el(doc, 'div', 'vles-message');
  status.setAttribute('role', 'status');
  status.hidden = true;
  const tell = (text, tone = 'info') => {
    status.hidden = !text;
    status.textContent = text || '';
    status.className = `vles-message${tone === 'error' ? ' is-error' : ''}`;
  };
  const fail = err => { if (live()) tell(errorText(err), 'error'); };

  // Collapsible embedded player container
  const playerWrap = el(doc, 'div', 'vles-player-wrap');
  playerWrap.hidden = true;

  // Body: sidebar (Chapters + Clips & Notes) + transcript
  const body = el(doc, 'div', 'vles-rbody');
  const sidebar = el(doc, 'aside', 'vles-sidebar');
  sidebar.hidden = true;
  const content = el(doc, 'div', 'vles-transcript');
  body.append(sidebar, content);

  // Sticky Ask bar (with Quote + Save Clip + Attached Frame preview)
  const ask = el(doc, 'form', 'vles-ask');
  const quoteBox = el(doc, 'div', 'vles-quote');
  quoteBox.hidden = true;
  const quoteTextEl = el(doc, 'span', 'vles-quote-text');
  const quoteControls = el(doc, 'div', 'vles-quote-controls');
  const clipNoteInput = el(doc, 'input', 'vles-input vles-clip-note-in');
  clipNoteInput.type = 'text';
  clipNoteInput.placeholder = 'Optional note for clip…';
  let clipColor = 'yellow';
  const swatchRow = el(doc, 'div', 'vles-swatches');
  const swatchBtns = [];
  for (const c of CLIP_COLORS) {
    const sw = el(doc, 'button', `vles-swatch is-${c.id}${c.id === clipColor ? ' is-picked' : ''}`);
    sw.type = 'button';
    sw.title = c.label;
    sw.setAttribute('aria-label', `${c.label} clip`);
    sw.addEventListener('click', () => {
      clipColor = c.id;
      for (const b of swatchBtns) b.classList.toggle('is-picked', b.dataset.color === clipColor);
    });
    sw.dataset.color = c.id;
    swatchBtns.push(sw);
    swatchRow.append(sw);
  }
  const saveClipBtn = actionButton('Save clip', 'Saving…', async () => {
    if (!video || !quote) return;
    const saved = await ctx.call('clip-add', {
      videoId: video.videoId,
      startSec: quoteTs !== null ? quoteTs : Math.floor(currentSec),
      endSec: quoteEndTs !== null ? quoteEndTs : (quoteTs !== null ? quoteTs : Math.floor(currentSec)),
      text: quote,
      note: clipNoteInput.value.trim(),
      color: clipColor,
    });
    if (!live()) return;
    video.clips = [...(video.clips || []), saved].sort((a, b) => a.startSec - b.startSec);
    clipNoteInput.value = '';
    setQuote('', null, null);
    sideTab = 'clips';
    sidebar.hidden = false;
    sidebarBtn.classList.add('is-active');
    renderSidebar();
    tell(`Saved clip at [${formatTs(saved.startSec)}].`);
  }, 'vles-btn', fail);
  quoteControls.append(swatchRow, clipNoteInput, saveClipBtn, button('Clear', () => setQuote('', null, null), 'vles-btn is-quiet'));
  quoteBox.append(quoteTextEl, quoteControls);

  const frameBox = el(doc, 'div', 'vles-frame-preview');
  frameBox.hidden = true;
  const frameThumb = el(doc, 'img', 'vles-frame-thumb');
  frameThumb.alt = 'Captured video frame';
  const frameLabel = el(doc, 'span', 'vles-meta');
  const cropFrameBtn = button('Crop region', () => openCropModal(), 'vles-btn is-quiet');
  const clearFrameBtn = button('Remove', () => setAttachedFrame(null), 'vles-btn is-quiet');
  frameBox.append(frameThumb, frameLabel, cropFrameBtn, clearFrameBtn);

  const questionInput = el(doc, 'input', 'vles-input');
  questionInput.type = 'text';
  questionInput.placeholder = 'Select transcript text, capture a frame, or ask a question about the video';
  const askRow = el(doc, 'div', 'vles-askrow');
  const askFrameBtn = actionButton('📷 Capture frame', 'Capturing…', () => captureCurrentFrame(), 'vles-btn', fail);
  const askNewBtn = el(doc, 'button', 'vles-btn is-primary', 'Ask in a new lesson');
  askNewBtn.type = 'submit';
  const askLastBtn = actionButton('Ask in last lesson', 'Sending…', async () => {
    if (!video || !video.chatId) return;
    const payload = buildAskPayload();
    await sendToExistingLesson(video.chatId, payload.text, payload.images);
    if (live()) { questionInput.value = ''; setAttachedFrame(null); }
  }, 'vles-btn', fail);
  askLastBtn.hidden = true;
  askRow.append(questionInput, askFrameBtn, askNewBtn, askLastBtn);
  ask.append(quoteBox, frameBox, askRow);

  root.append(stickyHead, status, playerWrap, body, ask);

  // State
  let video = null;
  let quote = '';
  let quoteTs = null;
  let quoteEndTs = null;
  let attachedFrame = null; // { sec, dataUrl, base64, width, height, sourceKind }
  let searchTerm = '';
  let matchEls = [];
  let matchIdx = -1;
  let segNodes = []; // [{ el, startSec, endSec, chapterIndex }]
  let activeSegIndex = -1;
  let sideTab = 'chapters'; // 'chapters' | 'clips'
  let selectedClipIds = new Set();
  let currentSec = 0;
  let isPlaying = false;
  let autoScroll = true;
  let lastUserScrollAt = 0;
  let lastSavedSec = -1;
  let saveTimer = 0;
  let playerVisible = true;
  let ytIframe = null;
  let ytHandshakeTimer = 0;
  let ytConnected = false;
  let localMediaEl = null;
  let localBlobUrl = null;
  let playerTimeLabel = null;
  let followToggle = null;
  let cropOverlay = null;

  const markUserScroll = () => { lastUserScrollAt = Date.now(); };
  if (scrollHost) scrollHost.addEventListener('wheel', markUserScroll, { passive: true, signal: abort.signal });
  win.addEventListener('wheel', markUserScroll, { passive: true, signal: abort.signal });

  function setQuote(text, ts, endTs) {
    quote = text;
    quoteTs = ts;
    quoteEndTs = endTs;
    quoteBox.hidden = !text;
    const prefix = ts !== null && ts !== undefined ? `[${formatTs(ts)}] ` : '';
    quoteTextEl.textContent = text ? `${prefix}“${text.length > 260 ? `${text.slice(0, 257)}…` : text}”` : '';
  }

  function setAttachedFrame(frame) {
    attachedFrame = frame;
    frameBox.hidden = !frame;
    if (frame) {
      frameThumb.src = frame.dataUrl;
      frameLabel.textContent = `Frame at [${formatTs(frame.sec)}] (${frame.width || '?'}×${frame.height || '?'})`;
    } else {
      frameThumb.removeAttribute('src');
      frameLabel.textContent = '';
    }
  }

  function surroundingTranscript(sec, windowSec = 25) {
    if (!video || !video.segments || !video.segments.length) return '';
    const near = video.segments.filter(s => s.endSec >= sec - windowSec && s.startSec <= sec + windowSec);
    if (!near.length) return '';
    return near.slice(0, 4).map(s => `[${formatTs(s.startSec)}] ${s.text}`).join('\n');
  }

  const buildAskPayload = () => {
    const asked = questionInput.value.trim();
    const label = video.source === 'file' ? `local video "${video.title}"` : `YouTube video "${video.title}" (${video.url})`;
    const parts = [`I am studying the ${label} [id: ${video.videoId}].`];
    if (!video.segments.length) parts.push('This file has no transcript yet.');
    const images = [];
    if (attachedFrame && attachedFrame.base64) {
      images.push({ type: 'image', data: attachedFrame.base64, mimeType: 'image/png' });
      parts.push(`I attached a video frame captured at [${formatTs(attachedFrame.sec)}].`);
      const near = surroundingTranscript(attachedFrame.sec, 25);
      if (near && !quote) parts.push(`Transcript around [${formatTs(attachedFrame.sec)}]:\n> ${near.replace(/\n+/g, '\n> ')}`);
    }
    if (quote) {
      const at = quoteTs !== null && quoteTs !== undefined ? ` around [${formatTs(quoteTs)}]` : '';
      parts.push(`This transcript excerpt${at}:\n> ${quote.replace(/\n+/g, '\n> ')}`);
    }
    if (asked) {
      parts.push(asked);
    } else if (attachedFrame) {
      parts.push(video.segments.length
        ? 'Explain what is shown in this frame and connect it to what the speaker is explaining.'
        : 'Explain what is shown in this frame.');
    } else if (quote) {
      parts.push('Explain this part clearly and connect it to the rest of the video (use video_transcript if you need surrounding context).');
    } else {
      parts.push('Teach me this video using video_transcript.');
    }
    return { text: parts.join('\n\n'), images };
  };

  ask.addEventListener('submit', async ev => {
    ev.preventDefault();
    if (!video || askNewBtn.disabled) return;
    if (!video.segments.length && !attachedFrame && !questionInput.value.trim()) {
      tell('Enter a question or capture a frame.');
      return;
    }
    askNewBtn.disabled = true;
    askNewBtn.textContent = 'Starting…';
    try {
      const payload = buildAskPayload();
      await startLesson(payload.text, video.videoId, payload.images);
      if (live()) { questionInput.value = ''; setAttachedFrame(null); }
    } catch (err) {
      fail(err);
    } finally {
      if (askNewBtn.isConnected) { askNewBtn.disabled = false; askNewBtn.textContent = 'Ask in a new lesson'; }
    }
  });

  content.addEventListener('mouseup', () => {
    win.setTimeout(() => {
      const sel = doc.getSelection();
      if (!sel || sel.isCollapsed || !sel.anchorNode || !content.contains(sel.anchorNode)) return;
      const text = sel.toString().replace(/\s+/g, ' ').trim();
      if (!text) return;
      const nodeEl = n => (n && n.nodeType === 1 ? n : (n && n.parentElement));
      const startSeg = nodeEl(sel.anchorNode)?.closest?.('.vles-seg');
      const endSeg = nodeEl(sel.focusNode)?.closest?.('.vles-seg');
      const a = startSeg ? Number(startSeg.dataset.start) : null;
      const b = endSeg ? Number(endSeg.dataset.end || endSeg.dataset.start) : a;
      const lo = Number.isFinite(a) && Number.isFinite(b) ? Math.min(a, b) : (Number.isFinite(a) ? a : null);
      const hi = Number.isFinite(a) && Number.isFinite(b) ? Math.max(a, b) : lo;
      setQuote(text.slice(0, 3000), lo, hi);
    }, 0);
  });

  // Playback position persistence & follow-along highlighting
  const persistPosition = (force = false) => {
    if (!video) return;
    const sec = Math.max(0, Math.floor(currentSec));
    if (!force && sec === lastSavedSec) return;
    lastSavedSec = sec;
    const autoWatched = video.durationSec > 30 && sec >= video.durationSec * 0.92;
    if (autoWatched && !video.watched) {
      video.watched = true;
      updateWatchedBtn();
    }
    void ctx.call('video-position', {
      videoId: video.videoId, lastSec: sec, watched: video.watched, durationSec: video.durationSec,
    }).catch(() => {});
  };

  const schedulePersistPosition = () => {
    if (saveTimer) return;
    saveTimer = win.setTimeout(() => {
      saveTimer = 0;
      if (live()) persistPosition(false);
    }, 2500);
  };

  const scrollNodeIntoView = (target, block = 'center') => {
    if (!target) return;
    if (scrollHost) {
      const hostRect = scrollHost.getBoundingClientRect();
      const rect = target.getBoundingClientRect();
      const offset = rect.top - hostRect.top + scrollHost.scrollTop;
      const desired = block === 'start' ? offset - 120 : offset - hostRect.height * 0.42;
      scrollHost.scrollTo({ top: Math.max(0, desired), behavior: 'smooth' });
    } else {
      target.scrollIntoView({ behavior: 'smooth', block });
    }
  };

  function syncTimeUI(sec, { allowAutoScroll = true } = {}) {
    currentSec = Math.max(0, Number(sec) || 0);
    if (playerTimeLabel && video) {
      playerTimeLabel.textContent = `${formatTs(currentSec)} / ${formatTs(video.durationSec)}`;
    }
    schedulePersistPosition();
    if (!segNodes.length) return;
    let found = -1;
    for (let i = 0; i < segNodes.length; i++) {
      const s = segNodes[i];
      if (currentSec >= s.startSec && (i === segNodes.length - 1 || currentSec < segNodes[i + 1].startSec)) {
        found = i;
        break;
      }
    }
    if (found < 0 && currentSec < segNodes[0].startSec) found = 0;
    if (found !== activeSegIndex) {
      if (activeSegIndex >= 0 && segNodes[activeSegIndex]) {
        segNodes[activeSegIndex].el.classList.remove('is-playing-seg');
      }
      activeSegIndex = found;
      if (activeSegIndex >= 0 && segNodes[activeSegIndex]) {
        const curNode = segNodes[activeSegIndex].el;
        curNode.classList.add('is-playing-seg');
        // Update active chapter in sidebar
        const chIdx = segNodes[activeSegIndex].chapterIndex;
        for (const item of sidebar.querySelectorAll('.vles-ch-item')) {
          item.classList.toggle('is-active-ch', Number(item.dataset.chapter) === chIdx);
        }
        if (allowAutoScroll && autoScroll && isPlaying && Date.now() - lastUserScrollAt > 3000) {
          scrollNodeIntoView(curNode, 'center');
        }
      }
    }
  }

  // Embedded Player (YouTube postMessage + Local HTML5 <video>/<audio>)
  function ytSend(payload) {
    if (!ytIframe || !ytIframe.contentWindow) return;
    try { ytIframe.contentWindow.postMessage(JSON.stringify(payload), '*'); } catch { /* ignore */ }
  }

  win.addEventListener('message', ev => {
    if (!live() || !ytIframe || ev.source !== ytIframe.contentWindow) return;
    let data = ev.data;
    if (typeof data === 'string') {
      try { data = JSON.parse(data); } catch { return; }
    }
    if (!data || typeof data !== 'object') return;
    if (data.event === 'onReady') {
      ytConnected = true;
      ytSend({ event: 'command', func: 'addEventListener', args: ['onStateChange'] });
    }
    if (data.event === 'infoDelivery' && data.info) {
      ytConnected = true;
      if (typeof data.info.playerState === 'number') {
        isPlaying = data.info.playerState === 1;
      }
      if (typeof data.info.currentTime === 'number' && Number.isFinite(data.info.currentTime)) {
        syncTimeUI(data.info.currentTime, { allowAutoScroll: true });
      }
    }
  }, { signal: abort.signal });

  function seekPlayer(sec, play = true) {
    const target = Math.max(0, Number(sec) || 0);
    syncTimeUI(target, { allowAutoScroll: false });
    if (video && video.source === 'file' && localMediaEl) {
      try {
        localMediaEl.currentTime = target;
        if (play) void localMediaEl.play().catch(() => {});
      } catch { /* ignore */ }
    } else if (ytIframe && playerVisible) {
      ytSend({ event: 'command', func: 'seekTo', args: [target, true] });
      if (play) ytSend({ event: 'command', func: 'playVideo', args: [] });
    }
    persistPosition(true);
  }

  function pausePlayer() {
    if (localMediaEl) { try { localMediaEl.pause(); } catch { /* ignore */ } }
    else if (ytIframe) ytSend({ event: 'command', func: 'pauseVideo', args: [] });
  }

  async function mountLocalMedia(startAt) {
    const isAudio = video.filePath && AUDIO_EXTS.has(video.filePath.slice(video.filePath.lastIndexOf('.')).toLowerCase());
    const loader = el(doc, 'div', 'vles-player-loading', 'Loading file…');
    const showSystemPlayer = (node, message) => {
      loader.textContent = message;
      loader.append(' ', button('Open in system player', () => void ctx.call('open-external', { url: video.filePath }).catch(fail)));
      if (node !== loader) node.replaceWith(loader);
    };
    playerWrap.append(loader);
    try {
      const first = await ctx.call('local-media-data', { videoId: video.videoId, start: 0, length: 2 * 1024 * 1024 });
      if (!live() || !loader.isConnected) return;
      if (first.tooLarge) {
        showSystemPlayer(loader, `This file is ${(first.size / (1024 * 1024)).toFixed(0)} MB. Use your system player for files over 60 MB.`);
        return;
      }
      const chunks = [base64ToUint8Array(first.data)];
      let offset = chunks[0].byteLength;
      while (offset < first.size) {
        const next = await ctx.call('local-media-data', { videoId: video.videoId, start: offset, length: 2 * 1024 * 1024 });
        if (!live() || !loader.isConnected) return;
        const arr = base64ToUint8Array(next.data);
        if (!arr.byteLength) break;
        chunks.push(arr);
        offset += arr.byteLength;
      }
      const blob = new Blob(chunks, { type: first.mimeType || 'video/mp4' });
      localBlobUrl = win.URL.createObjectURL(blob);
      const media = el(doc, isAudio ? 'audio' : 'video', isAudio ? 'vles-local-audio' : 'vles-local-video');
      media.controls = true;
      media.preload = 'metadata';
      media.src = localBlobUrl;
      media.addEventListener('loadedmetadata', () => {
        if (!live() || localMediaEl !== media) return;
        if (startAt > 0 && startAt < media.duration) media.currentTime = startAt;
        if (Number.isFinite(media.duration) && media.duration > 0 && video.durationSec !== media.duration) {
          video.durationSec = media.duration;
          syncTimeUI(media.currentTime, { allowAutoScroll: false });
          persistPosition(true);
          renderSegments();
        }
      }, { once: true });
      media.addEventListener('error', () => {
        if (!live() || localMediaEl !== media) return;
        localMediaEl = null;
        isPlaying = false;
        showSystemPlayer(media, 'This file could not play in Video Lessons.');
      }, { once: true });
      media.addEventListener('timeupdate', () => {
        if (live() && localMediaEl === media) syncTimeUI(media.currentTime, { allowAutoScroll: true });
      });
      media.addEventListener('play', () => { isPlaying = true; });
      media.addEventListener('pause', () => {
        if (!live() || localMediaEl !== media) return;
        isPlaying = false;
        persistPosition(true);
      });
      localMediaEl = media;
      loader.replaceWith(media);
    } catch (err) {
      if (live() && loader.isConnected) showSystemPlayer(loader, `Could not open this file. ${errorText(err)}`);
    }
  }

  function renderPlayer(startAt) {
    win.clearInterval(ytHandshakeTimer);
    ytHandshakeTimer = 0;
    ytIframe = null;
    localMediaEl = null;
    if (localBlobUrl) { try { win.URL.revokeObjectURL(localBlobUrl); } catch { /* ignore */ } localBlobUrl = null; }
    playerWrap.replaceChildren();
    playerWrap.hidden = !playerVisible;
    if (!video || !playerVisible) return;

    const frameStage = el(doc, 'div', 'vles-player-stage');
    if (video.source === 'file') {
      playerWrap.append(frameStage);
      void mountLocalMedia(startAt);
    } else {
      const iframe = el(doc, 'iframe', 'vles-yt-frame');
      const startParam = startAt > 0 ? `&start=${Math.floor(startAt)}` : '';
      iframe.src = `https://www.youtube-nocookie.com/embed/${encodeURIComponent(video.videoId)}?enablejsapi=1&rel=0${startParam}`;
      iframe.title = video.title;
      iframe.allow = 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture';
      iframe.allowFullscreen = true;
      ytConnected = false;
      const handshake = () => {
        if (!live() || !iframe.isConnected) { win.clearInterval(ytHandshakeTimer); return; }
        ytSend({ event: 'listening', id: 1, channel: 'widget' });
        ytSend({ event: 'command', func: 'addEventListener', args: ['onStateChange'] });
        if (ytConnected) { win.clearInterval(ytHandshakeTimer); ytHandshakeTimer = 0; }
      };
      iframe.addEventListener('load', () => {
        handshake();
        ytHandshakeTimer = win.setInterval(handshake, 900);
      });
      ytIframe = iframe;
      frameStage.append(iframe);
      playerWrap.append(frameStage);
    }

    // Player mini-controls strip
    const strip = el(doc, 'div', 'vles-player-bar');
    playerTimeLabel = el(doc, 'span', 'vles-player-time', `${formatTs(currentSec)} / ${formatTs(video.durationSec)}`);
    followToggle = el(doc, 'label', 'vles-follow-toggle');
    followToggle.hidden = !video.segments.length;
    const followCb = el(doc, 'input');
    followCb.type = 'checkbox';
    followCb.checked = autoScroll;
    followCb.addEventListener('change', () => { autoScroll = followCb.checked; });
    followToggle.append(followCb, ' Follow transcript');

    const capBtn = actionButton('📷 Ask about this frame', 'Capturing…', () => captureCurrentFrame(), 'vles-btn', fail);
    const extBtn = button(video.source === 'file' ? 'Open file' : 'Open on YouTube at timestamp', () => {
      const target = video.source === 'file' ? video.filePath : `https://youtu.be/${video.videoId}?t=${Math.floor(currentSec)}`;
      void ctx.call('open-external', { url: target }).catch(fail);
    }, 'vles-btn is-quiet');
    strip.append(playerTimeLabel, followToggle, capBtn, extBtn);
    playerWrap.append(strip);
  }

  // Frame Capture & Interactive Drag-to-Crop Modal
  async function captureCurrentFrame() {
    if (!video) return;
    const sec = Math.max(0, Math.floor(currentSec));
    pausePlayer();

    // Instant lossless capture if local <video> is loaded in DOM
    if (localMediaEl && localMediaEl.tagName === 'VIDEO' && localMediaEl.videoWidth > 0) {
      const scale = Math.min(1, 1280 / localMediaEl.videoWidth);
      const cw = Math.round(localMediaEl.videoWidth * scale);
      const ch = Math.round(localMediaEl.videoHeight * scale);
      const canvas = doc.createElement('canvas');
      canvas.width = cw;
      canvas.height = ch;
      canvas.getContext('2d').drawImage(localMediaEl, 0, 0, cw, ch);
      const dataUrl = canvas.toDataURL('image/png');
      setAttachedFrame({ sec, dataUrl, base64: dataUrl.split(',')[1] || '', width: cw, height: ch, sourceKind: 'local-video' });
      questionInput.focus();
      tell(`Captured frame at [${formatTs(sec)}]. Ask your question or click Crop region.`);
      return;
    }

    tell(`Capturing frame at [${formatTs(sec)}]…`);
    const frame = await ctx.call('video-frame', { videoId: video.videoId, sec });
    if (!live()) return;
    if (frame.kind === 'png' && frame.data) {
      const dataUrl = `data:${frame.mimeType || 'image/png'};base64,${frame.data}`;
      const dims = await new Promise(resolve => {
        const img = new doc.defaultView.Image();
        img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
        img.onerror = () => resolve({ width: 0, height: 0 });
        img.src = dataUrl;
      });
      setAttachedFrame({ sec, dataUrl, base64: frame.data, width: dims.width, height: dims.height, sourceKind: 'hd' });
    } else if (frame.kind === 'storyboard' && frame.data) {
      const spriteUrl = `data:${frame.mimeType || 'image/jpeg'};base64,${frame.data}`;
      const cropped = await cropImageViaCanvas(doc, spriteUrl, frame.cropX, frame.cropY, frame.cropW, frame.cropH);
      setAttachedFrame({ sec, ...cropped, sourceKind: 'storyboard' });
    } else {
      throw new Error('Could not capture a frame for this video.');
    }
    questionInput.focus();
    tell(`Captured frame at [${formatTs(sec)}]. Ask your question or click Crop region.`);
  }

  function openCropModal() {
    if (!attachedFrame) return;
    if (cropOverlay) cropOverlay.remove();

    const overlay = el(doc, 'div', 'vles-crop-modal');
    const card = el(doc, 'div', 'vles-crop-card');
    card.append(el(doc, 'div', 'vles-crop-head', 'Drag a box over the diagram, equation, or code you want to ask about'));

    const stage = el(doc, 'div', 'vles-crop-stage');
    const img = el(doc, 'img', 'vles-crop-img');
    img.src = attachedFrame.dataUrl;
    img.draggable = false;
    const box = el(doc, 'div', 'vles-crop-box');
    box.hidden = true;
    stage.append(img, box);

    let dragStart = null;
    let rectPx = null;
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    const relPoint = ev => {
      const r = img.getBoundingClientRect();
      return { x: clamp(ev.clientX - r.left, 0, r.width), y: clamp(ev.clientY - r.top, 0, r.height), w: r.width, h: r.height };
    };
    stage.addEventListener('mousedown', ev => {
      ev.preventDefault();
      dragStart = relPoint(ev);
      rectPx = null;
      box.hidden = false;
      box.style.left = `${dragStart.x}px`;
      box.style.top = `${dragStart.y}px`;
      box.style.width = '0px';
      box.style.height = '0px';
    });
    const onMove = ev => {
      if (!dragStart) return;
      const cur = relPoint(ev);
      const x = Math.min(dragStart.x, cur.x);
      const y = Math.min(dragStart.y, cur.y);
      const w = Math.abs(cur.x - dragStart.x);
      const h = Math.abs(cur.y - dragStart.y);
      rectPx = { x, y, w, h, dispW: cur.w, dispH: cur.h };
      box.style.left = `${x}px`;
      box.style.top = `${y}px`;
      box.style.width = `${w}px`;
      box.style.height = `${h}px`;
    };
    const onUp = () => { dragStart = null; };
    win.addEventListener('mousemove', onMove);
    win.addEventListener('mouseup', onUp);

    const closeModal = () => {
      win.removeEventListener('mousemove', onMove);
      win.removeEventListener('mouseup', onUp);
      overlay.remove();
      cropOverlay = null;
    };

    const actions = el(doc, 'div', 'vles-crop-actions');
    const applyBtn = button('Use selected region', async () => {
      if (!rectPx || rectPx.w < 10 || rectPx.h < 10) { closeModal(); return; }
      const sx = (rectPx.x / rectPx.dispW) * img.naturalWidth;
      const sy = (rectPx.y / rectPx.dispH) * img.naturalHeight;
      const sw = (rectPx.w / rectPx.dispW) * img.naturalWidth;
      const sh = (rectPx.h / rectPx.dispH) * img.naturalHeight;
      const cropped = await cropImageViaCanvas(doc, attachedFrame.dataUrl, sx, sy, sw, sh);
      setAttachedFrame({ ...attachedFrame, ...cropped });
      closeModal();
    }, 'vles-btn is-primary is-compact');
    actions.append(applyBtn, button('Cancel', closeModal, 'vles-btn is-quiet'));
    card.append(stage, actions);
    overlay.append(card);
    doc.body.append(overlay);
    cropOverlay = overlay;
  }

  // Header Toolbar Controls
  const playerBtn = button('Player', () => {
    playerVisible = !playerVisible;
    playerBtn.classList.toggle('is-active', playerVisible);
    renderPlayer(currentSec);
  }, 'vles-btn is-quiet is-active');

  const sidebarBtn = button('Chapters & Clips', () => {
    sidebar.hidden = !sidebar.hidden;
    sidebarBtn.classList.toggle('is-active', !sidebar.hidden);
  }, 'vles-btn is-quiet');

  const searchInput = el(doc, 'input', 'vles-input vles-search');
  searchInput.type = 'search';
  searchInput.placeholder = 'Search transcript…';
  searchInput.addEventListener('input', () => { searchTerm = searchInput.value.trim(); renderSegments(); });
  searchInput.addEventListener('keydown', ev => {
    if (ev.key === 'Enter' && matchEls.length) { ev.preventDefault(); jumpMatch(ev.shiftKey ? -1 : 1); }
  });
  const searchCount = el(doc, 'span', 'vles-meta');
  const prevMatchBtn = button('◀', () => jumpMatch(-1), 'vles-btn is-quiet');
  const nextMatchBtn = button('▶', () => jumpMatch(1), 'vles-btn is-quiet');
  prevMatchBtn.hidden = true;
  nextMatchBtn.hidden = true;

  const langSelect = el(doc, 'select', 'vles-select');
  langSelect.setAttribute('aria-label', 'Caption language');
  langSelect.hidden = true;
  langSelect.addEventListener('change', async () => {
    if (!video) return;
    tell(`Loading ${langSelect.value} captions…`);
    try {
      const res = await ctx.call('video-fetch', { url: video.url, lang: langSelect.value, refresh: true });
      if (!live()) return;
      const nextV = res.video || res;
      video = { ...video, ...nextV };
      tell('');
      renderVideoContent();
    } catch (err) { fail(err); }
  });

  const watchedBtn = button('Mark watched', () => {
    if (!video) return;
    video.watched = !video.watched;
    updateWatchedBtn();
    persistPosition(true);
  }, 'vles-btn is-quiet');
  const updateWatchedBtn = () => {
    if (!video) return;
    watchedBtn.textContent = video.watched ? '✓ Watched' : 'Mark watched';
    watchedBtn.classList.toggle('is-active', Boolean(video.watched));
  };

  // Save to Library Subject dropdown
  const saveLibSelect = el(doc, 'select', 'vles-select');
  saveLibSelect.setAttribute('aria-label', 'Save transcript to Library subject');
  saveLibSelect.hidden = true;
  saveLibSelect.addEventListener('change', async () => {
    const subject = saveLibSelect.value;
    saveLibSelect.value = '';
    if (!video || !subject) return;
    tell(`Saving notes & transcript to "${subject}"…`);
    try {
      const saved = await ctx.call('video-save-to-library', { videoId: video.videoId, subject });
      if (live()) tell(`Saved Markdown copy to ${saved.subject}/Video notes.`);
    } catch (err) { fail(err); }
  });

  const teachPromptFor = (v, chapter) => {
    if (chapter) {
      return `Teach me Chapter ${chapter.index} ("${chapter.title}", ${formatTs(chapter.startSec)}–${formatTs(chapter.endSec)}) from "${v.title}" (${v.url || v.videoId}). Use video_transcript to read that chapter first.`;
    }
    return `Teach me this video: "${v.title}" (${v.url || v.videoId}). Use video_transcript to read its transcript and chapters first, then guide me through the key concepts.`;
  };

  const fcBtn = actionButton('Flashcards', 'Creating…', async () => {
    if (!video) return;
    const msg = await exportToFlashcards(video);
    if (msg && live()) tell(msg);
  }, 'vles-btn', fail);

  const teachBtn = actionButton('Teach me', 'Starting…', () => {
    if (!video) return;
    return startLesson(teachPromptFor(video), video.videoId);
  }, 'vles-btn is-primary is-compact', fail);

  nav.append(playerBtn, sidebarBtn, searchInput, searchCount, prevMatchBtn, nextMatchBtn, langSelect, watchedBtn, saveLibSelect, fcBtn, teachBtn);

  const transcriptOffer = el(doc, 'div', 'vles-offer');
  const transcriptMessage = el(doc, 'div', 'vles-main');
  transcriptMessage.setAttribute('role', 'status');
  let transcriptBusy = false;
  const transcriptButton = button('Transcribe with Whisper', async () => {
    if (transcriptButton.disabled) return;
    transcriptBusy = true;
    tell('');
    updateTranscriptOffer();
    try {
      if (!video.whisper.installed) {
        await ctx.call('whisper-install');
      } else {
        const transcript = await ctx.call('video-transcribe', { filePath: video.filePath });
        if (!live()) return;
        video = { ...video, ...transcript, durationSec: video.durationSec || transcript.durationSec };
        renderSegments();
        tell('Transcript is ready.');
      }
    } catch (err) {
      fail(err);
    } finally {
      transcriptBusy = false;
      if (live() && transcriptOffer.isConnected) await refreshWhisper();
    }
  }, 'vles-btn is-primary is-compact');
  transcriptOffer.append(transcriptMessage, transcriptButton);

  function updateTranscriptOffer() {
    const w = video.whisper;
    transcriptButton.disabled = w.installing || Boolean(w.activeJob) || transcriptBusy;
    if (w.installing || w.activeJob || transcriptBusy) {
      transcriptButton.hidden = true;
      transcriptMessage.textContent = w.installing
        ? (w.stage || 'Setting up Whisper…')
        : (w.activeJob?.stage || 'Starting Whisper…');
      return;
    }
    transcriptButton.hidden = false;
    transcriptButton.textContent = w.installed ? 'Transcribe with Whisper' : 'Install Whisper';
    transcriptMessage.textContent = !w.installed && w.error
      ? w.error
      : 'Add a transcript with Whisper.';
  }

  let whisperStatusRequest = 0;
  async function refreshWhisper() {
    const request = ++whisperStatusRequest;
    try {
      const whisper = await ctx.call('whisper-status');
      if (!live() || request !== whisperStatusRequest || !transcriptOffer.isConnected) return;
      video.whisper = whisper;
      updateTranscriptOffer();
    } catch (err) {
      if (live() && request === whisperStatusRequest) {
        updateTranscriptOffer();
        fail(err);
      }
    }
  }
  const stopWhisperUpdates = ctx.onNotification(ev => {
    if (transcriptOffer.isConnected && ev.topic === 'changed' && (!ev.pluginId || ev.pluginId === ctx.manifest.id)) {
      void refreshWhisper();
    }
  });

  function jumpMatch(delta) {
    if (!matchEls.length) return;
    matchIdx = ((matchIdx + delta) % matchEls.length + matchEls.length) % matchEls.length;
    matchEls.forEach((m, i) => m.classList.toggle('is-current', i === matchIdx));
    scrollNodeIntoView(matchEls[matchIdx], 'center');
    searchCount.textContent = `${matchIdx + 1}/${matchEls.length}`;
  }

  function appendHighlightedText(parent, text, needle) {
    if (!needle || needle.length < 2) { parent.textContent = text; return; }
    const lower = text.toLowerCase();
    const q = needle.toLowerCase();
    let idx = 0;
    let at = lower.indexOf(q, idx);
    while (at >= 0) {
      if (at > idx) parent.append(doc.createTextNode(text.slice(idx, at)));
      const mark = el(doc, 'mark', 'vles-mark', text.slice(at, at + needle.length));
      matchEls.push(mark);
      parent.append(mark);
      idx = at + needle.length;
      at = lower.indexOf(q, idx);
    }
    if (idx < text.length) parent.append(doc.createTextNode(text.slice(idx)));
  }

  // Sidebar (Chapters + Clips & Notes)
  function renderSidebar() {
    sidebar.replaceChildren();
    if (!video) return;
    const chapters = video.chapters || [];
    const clips = video.clips || [];

    const tabs = el(doc, 'div', 'vles-sidetabs');
    const chTab = button(`Chapters (${chapters.length})`, () => { sideTab = 'chapters'; renderSidebar(); }, `vles-sidetab${sideTab === 'chapters' ? ' is-active' : ''}`);
    const clTab = button(`Clips (${clips.length})`, () => { sideTab = 'clips'; renderSidebar(); }, `vles-sidetab${sideTab === 'clips' ? ' is-active' : ''}`);
    tabs.append(chTab, clTab);
    sidebar.append(tabs);

    if (sideTab === 'chapters') {
      if (!chapters.length) {
        sidebar.append(el(doc, 'p', 'vles-empty', 'No chapters in this video.'));
        return;
      }
      const list = el(doc, 'div', 'vles-ch-list');
      for (const ch of chapters) {
        const item = el(doc, 'button', 'vles-ch-item');
        item.type = 'button';
        item.dataset.chapter = String(ch.index);
        item.append(el(doc, 'span', 'vles-ch-ts', formatTs(ch.startSec)), el(doc, 'span', 'vles-ch-name', ch.title));
        item.addEventListener('click', () => {
          seekPlayer(ch.startSec, true);
          const target = content.querySelector(`.vles-ch-head[data-chapter="${ch.index}"]`)
            || segNodes.find(s => s.startSec >= ch.startSec)?.el;
          if (target) scrollNodeIntoView(target, 'start');
        });
        list.append(item);
      }
      sidebar.append(list);
      return;
    }

    // Clips & Notes tab
    if (!clips.length) {
      sidebar.append(el(doc, 'p', 'vles-empty', 'Select any transcript passage below and click "Save clip" to collect key moments & notes.'));
      return;
    }

    const actions = el(doc, 'div', 'vles-clip-bulk');
    const targetClips = () => {
      const picked = clips.filter(c => selectedClipIds.has(c.id));
      return picked.length ? picked : clips;
    };
    actions.append(
      actionButton('Lesson from clips', 'Starting…', () => {
        const chosen = targetClips();
        const bodyTxt = chosen.map(c => `- [${formatTs(c.startSec)}] "${c.text}"${c.note ? ` (Note: ${c.note})` : ''}`).join('\n');
        return startLesson(`I saved ${chosen.length} key clip(s) from "${video.title}" (${video.url || video.videoId}):\n\n${bodyTxt}\n\nTeach me these ideas, connect them together, and quiz me.`, video.videoId);
      }, 'vles-btn is-primary is-compact', fail),
      actionButton('Flashcards', 'Creating…', async () => {
        const msg = await exportClipsToFlashcards(video, targetClips());
        if (msg && live()) tell(msg);
      }, 'vles-btn', fail),
    );
    sidebar.append(actions);

    const list = el(doc, 'div', 'vles-clip-list');
    for (const c of clips) {
      const card = el(doc, 'div', `vles-clip-card is-${c.color || 'yellow'}`);
      const head = el(doc, 'div', 'vles-clip-head');
      const cb = el(doc, 'input');
      cb.type = 'checkbox';
      cb.checked = selectedClipIds.has(c.id);
      cb.title = 'Select clip for lesson / flashcards';
      cb.addEventListener('change', () => {
        if (cb.checked) selectedClipIds.add(c.id); else selectedClipIds.delete(c.id);
      });
      const tsBtn = button(formatTs(c.startSec), () => {
        seekPlayer(c.startSec, true);
        const target = segNodes.find(s => s.endSec >= c.startSec)?.el;
        if (target) scrollNodeIntoView(target, 'center');
      }, 'vles-ts');
      const delBtn = button('×', async () => {
        try {
          await ctx.call('clip-delete', { videoId: video.videoId, id: c.id });
          if (!live()) return;
          video.clips = video.clips.filter(x => x.id !== c.id);
          selectedClipIds.delete(c.id);
          renderSidebar();
        } catch (err) { fail(err); }
      }, 'vles-btn is-quiet');
      delBtn.title = 'Delete clip';
      head.append(cb, tsBtn, delBtn);

      const snippet = el(doc, 'div', 'vles-clip-text', c.text);
      const noteIn = el(doc, 'textarea', 'vles-clip-note');
      noteIn.rows = 2;
      noteIn.placeholder = 'Add a note…';
      noteIn.value = c.note || '';
      noteIn.addEventListener('change', async () => {
        try {
          const updated = await ctx.call('clip-update', { videoId: video.videoId, id: c.id, note: noteIn.value });
          if (live()) c.note = updated.note;
        } catch (err) { fail(err); }
      });
      card.append(head, snippet, noteIn);
      list.append(card);
    }
    sidebar.append(list);
  }

  // Segments List
  function renderSegments() {
    content.replaceChildren();
    matchEls = [];
    matchIdx = -1;
    segNodes = [];
    activeSegIndex = -1;
    if (!video) return;
    const hasTranscript = video.segments.length > 0;
    if (followToggle) followToggle.hidden = !hasTranscript;
    questionInput.placeholder = hasTranscript
      ? 'Select transcript text, capture a frame, or ask a question about the video'
      : 'Capture a frame or ask a question';
    searchInput.hidden = !hasTranscript;
    teachBtn.hidden = !hasTranscript;
    fcBtn.hidden = !hasTranscript;
    saveLibSelect.hidden = !hasTranscript || !video.librarySubjects?.length;

    const metaCard = el(doc, 'div', 'vles-vhead');
    if (video.thumbnail) {
      const thumb = el(doc, 'img', 'vles-thumb-lg');
      thumb.src = video.thumbnail;
      thumb.alt = '';
      metaCard.append(thumb);
    }
    const metaBox = el(doc, 'div', 'vles-main');
    const bits = [
      video.channel,
      video.durationSec ? formatTs(video.durationSec) : '',
      video.chapters.length ? `${video.chapters.length} chapters` : '',
      hasTranscript ? `${video.segments.length} segments` : '',
      video.language && video.language.name,
    ].filter(Boolean);
    metaBox.append(el(doc, 'h1', 'vles-vtitle', video.title), el(doc, 'div', 'vles-meta', bits.join(' · ')));
    metaCard.append(metaBox);
    content.append(metaCard);
    if (video.source === 'file' && !hasTranscript) {
      updateTranscriptOffer();
      content.append(transcriptOffer);
      return;
    }

    const chMap = new Map((video.chapters || []).map(c => [c.index, c]));
    let lastCh = -1;
    for (const seg of video.segments || []) {
      if (seg.chapterIndex && seg.chapterIndex !== lastCh && chMap.has(seg.chapterIndex)) {
        const ch = chMap.get(seg.chapterIndex);
        const chRow = el(doc, 'div', 'vles-ch-head');
        chRow.dataset.chapter = String(ch.index);
        chRow.append(
          el(doc, 'h2', 'vles-ch-title', `${ch.index}. ${ch.title}`),
          button('Teach chapter', () => void startLesson(teachPromptFor(video, ch), video.videoId).catch(fail), 'vles-btn is-quiet'),
        );
        content.append(chRow);
        lastCh = seg.chapterIndex;
      }
      const segEl = el(doc, 'div', 'vles-seg');
      segEl.dataset.start = String(seg.startSec);
      segEl.dataset.end = String(seg.endSec);
      const tsBtn = button(formatTs(seg.startSec), (_b, ev) => {
        if (ev && ev.shiftKey && video.url) {
          void ctx.call('open-external', { url: `https://youtu.be/${video.videoId}?t=${seg.startSec}` }).catch(fail);
        } else {
          seekPlayer(seg.startSec, true);
        }
      }, 'vles-ts');
      tsBtn.title = `Jump player to ${formatTs(seg.startSec)} (Shift+click opens externally)`;
      const txt = el(doc, 'p', 'vles-seg-text');
      appendHighlightedText(txt, seg.text, searchTerm);
      segEl.append(tsBtn, txt);
      content.append(segEl);
      segNodes.push({ el: segEl, startSec: seg.startSec, endSec: seg.endSec, chapterIndex: seg.chapterIndex });
    }

    if (searchTerm.length >= 2) {
      searchCount.textContent = matchEls.length ? `1/${matchEls.length}` : '0 matches';
      prevMatchBtn.hidden = matchEls.length <= 1;
      nextMatchBtn.hidden = matchEls.length <= 1;
      if (matchEls.length) jumpMatch(0);
    } else {
      searchCount.textContent = '';
      prevMatchBtn.hidden = true;
      nextMatchBtn.hidden = true;
    }

    syncTimeUI(currentSec, { allowAutoScroll: false });
  }

  function renderPlaylistNav() {
    playlistNav.replaceChildren();
    const pl = video && video.playlistContext;
    if (!pl) { playlistNav.hidden = true; return; }
    playlistNav.hidden = false;
    const openItem = async item => {
      try {
        tell(`Opening "${item.title}"…`);
        const res = await ctx.call('video-fetch', { url: item.url });
        if (!live()) return;
        if (res.kind === 'no-captions') {
          tell(res.message, 'error');
          return;
        }
        const nextId = (res.video && res.video.videoId) || item.videoId;
        persistPosition(true);
        onOpenVideo(nextId, 0);
      } catch (err) { fail(err); }
    };
    const prevBtn = button('◀ Prev', () => pl.prevVideo && void openItem(pl.prevVideo), 'vles-btn is-quiet');
    prevBtn.disabled = !pl.prevVideo;
    if (pl.prevVideo) prevBtn.title = `Previous in ${pl.playlistTitle}: ${pl.prevVideo.title}`;
    const pos = el(doc, 'span', 'vles-meta', `${pl.index}/${pl.total}`);
    pos.title = pl.playlistTitle;
    const nextBtn = button('Next ▶', () => pl.nextVideo && void openItem(pl.nextVideo), 'vles-btn is-quiet');
    nextBtn.disabled = !pl.nextVideo;
    if (pl.nextVideo) nextBtn.title = `Next in ${pl.playlistTitle}: ${pl.nextVideo.title}`;
    playlistNav.append(prevBtn, pos, nextBtn);
  }

  function renderVideoContent() {
    titleEl.textContent = video.title;
    titleEl.title = video.title;
    askLastBtn.hidden = !video.chatId;
    if (video.chatId) askLastBtn.title = `Sends directly to “${video.chatTitle}”`;
    updateWatchedBtn();
    renderPlaylistNav();

    // Language dropdown
    const langs = video.availableLanguages || [];
    langSelect.replaceChildren();
    for (const l of langs) {
      const opt = el(doc, 'option', '', l.name || l.code);
      opt.value = l.code;
      if (video.language && video.language.code === l.code) opt.selected = true;
      langSelect.append(opt);
    }
    langSelect.hidden = langs.length <= 1;

    // Save to Library subjects dropdown
    const subjects = video.librarySubjects || [];
    saveLibSelect.replaceChildren();
    if (subjects.length) {
      const def = el(doc, 'option', '', 'Save to Library…');
      def.value = '';
      saveLibSelect.append(def);
      for (const s of subjects) {
        const opt = el(doc, 'option', '', s);
        opt.value = s;
        saveLibSelect.append(opt);
      }
      saveLibSelect.hidden = false;
    } else {
      saveLibSelect.hidden = true;
    }

    const startAt = initialSec !== null && initialSec !== undefined ? Number(initialSec) : (video.lastSec || 0);
    currentSec = Math.max(0, Number(startAt) || 0);
    lastSavedSec = Math.floor(currentSec);

    // Choose sensible default sidebar tab
    const hasChapters = Boolean(video.chapters && video.chapters.length);
    const hasClips = Boolean(video.clips && video.clips.length);
    if (!hasChapters && hasClips) sideTab = 'clips';
    else sideTab = 'chapters';
    sidebar.hidden = (!hasChapters && !hasClips) || (win.innerWidth || 1200) < 900;
    sidebarBtn.classList.toggle('is-active', !sidebar.hidden);
    renderSidebar();

    renderPlayer(currentSec);
    renderSegments();

    // Scroll to resumed/requested timestamp after render
    if (currentSec > 5 && segNodes.length) {
      const target = segNodes.find(s => s.endSec >= currentSec)?.el;
      if (target) win.setTimeout(() => { if (live()) scrollNodeIntoView(target, 'center'); }, 120);
    }
  }

  // Save playback position when hiding tab or closing window
  const onHide = () => { if (doc.visibilityState === 'hidden') persistPosition(true); };
  const onBeforeUnload = () => persistPosition(true);
  doc.addEventListener('visibilitychange', onHide, { signal: abort.signal });
  win.addEventListener('beforeunload', onBeforeUnload, { signal: abort.signal });

  const release = () => {
    persistPosition(true);
    stopWhisperUpdates();
    win.clearTimeout(saveTimer);
    win.clearInterval(ytHandshakeTimer);
    if (cropOverlay) { cropOverlay.remove(); cropOverlay = null; }
    if (localBlobUrl) { try { win.URL.revokeObjectURL(localBlobUrl); } catch { /* ignore */ } localBlobUrl = null; }
    abort.abort();
  };
  const leave = () => {
    release();
    onLeave();
  };

  ctx.call('video-open', { videoId }).then(res => {
    if (!live()) return;
    video = res;
    renderVideoContent();
  }).catch(err => {
    if (!live()) return;
    titleEl.textContent = 'Could not load video';
    fail(err);
  });

  return release;
}
