// Video list and LearnHarness actions.
import { mountVideoReader, formatTs } from './assets/video-reader.js';

const videoIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="3"/><polygon points="10 9 15 12 10 15 10 9" fill="currentColor" stroke="none"/></svg>';

const el = (doc, tag, className, text) => {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};
const errorText = err => (err && err.message ? err.message : String(err));
const randomId = win => (win.crypto && typeof win.crypto.randomUUID === 'function'
  ? win.crypto.randomUUID()
  : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);

export function activate(ctx) {
  const registrations = [];
  const refreshers = new Set();
  const refreshAll = () => { for (const fn of refreshers) void fn(); };
  const ui = {
    openVideoId: null,
    openSec: null,
    expandedPlaylists: new Set(),
    showLocalVideos: false,
  };

  const mountView = (container, signal) => {
    const doc = container.ownerDocument;
    const win = doc.defaultView;
    const root = el(doc, 'div', 'vles');
    container.append(root);

    let state = null;
    let urlDraft = '';
    let searchQuery = '';
    let searchResults = null;
    let searchTimer = 0;
    let noCaptionsOffer = null; // { metadata, message }
    let message = null;
    let messageTimer = 0;
    let closeReader = null;

    const say = (text, tone = 'info') => {
      message = { text, tone };
      win.clearTimeout(messageTimer);
      messageTimer = win.setTimeout(() => {
        message = null;
        if (!signal.aborted && !ui.openVideoId) render();
      }, 9000);
      if (!ui.openVideoId) render();
    };
    const load = async () => {
      const next = await ctx.call('state');
      if (signal.aborted) return;
      state = next;
      if (!ui.openVideoId) render();
    };
    const readResponseError = async response => {
      try {
        const body = await response.json();
        if (body && typeof body.error === 'string' && body.error) return body.error;
      } catch { /* ignore */ }
      return `the app answered ${response.status}`;
    };

    const startLesson = async (text, videoId, images = []) => {
      let id = null;
      try {
        const res = await win.fetch('/api/chats', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: text.slice(0, 120) }),
        });
        if (!res.ok) throw new Error(await readResponseError(res));
        const created = await res.json();
        if (typeof created.id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(created.id)) throw new Error('the app returned no lesson id');
        id = created.id;

        if (images && images.length) {
          const sendRes = await win.fetch('/api/chat', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chatId: id, input: { type: 'text', text, images } }),
          });
          if (!sendRes.ok) throw new Error(await readResponseError(sendRes));
        } else {
          win.sessionStorage.setItem(`lh.openingPrompt.${id}`, JSON.stringify({ text, attempted: false }));
        }
      } catch (error) {
        let copied = true;
        try { await win.navigator.clipboard.writeText(text); } catch { copied = false; }
        throw new Error(copied
          ? `Could not start the lesson automatically (${errorText(error)}). The prompt is copied—paste it into a new lesson.`
          : `Could not start the lesson automatically (${errorText(error)}).`);
      }
      if (videoId) { try { await ctx.call('lesson-started', { videoId, chatId: id }); } catch { /* ignore */ } }
      ctx.app.openSession(id);
    };

    const sendToExistingLesson = async (chatId, text, images = []) => {
      const imgPayload = images && images.length ? { images } : {};
      try {
        const res = await win.fetch('/api/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chatId, input: { type: 'text', text, ...imgPayload } }),
        });
        if (res.status === 409) {
          const steerRes = await win.fetch(`/api/chats/${encodeURIComponent(chatId)}/steer`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ input: { type: 'steer', id: `steer_${randomId(win)}`, text, ...imgPayload } }),
          });
          if (!steerRes.ok) throw new Error(await readResponseError(steerRes));
          ctx.app.openSession(chatId);
          return;
        }
        if (!res.ok) throw new Error(await readResponseError(res));
        ctx.app.openSession(chatId);
      } catch (error) {
        let copied = true;
        try { await win.navigator.clipboard.writeText(text); } catch { copied = false; }
        throw new Error(copied
          ? `Could not send directly to that lesson (${errorText(error)}). The message is copied to your clipboard.`
          : `Could not send directly to that lesson (${errorText(error)}).`);
      }
    };

    const callFlashcards = async (operation, input) => {
      const res = await win.fetch('/api/plugins/flashcards/call', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ operation, input }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `Flashcards answered ${res.status}`);
      return body.result;
    };

    const exportMarkdownToFlashcards = async (deckName, markdown, fallbackPrompt, videoId) => {
      try {
        const plan = await callFlashcards('preflight-file', { name: deckName, markdown });
        if (plan && plan.existingSourceId) return `Flashcards already exist in “${plan.name}”.`;
        if (plan && plan.id) {
          await callFlashcards('start-generation', { preflightId: plan.id, requestId: randomId(win) });
          return `Started generating flashcards in “${deckName}”.`;
        }
      } catch { /* fall back to lesson */ }
      await startLesson(fallbackPrompt, videoId);
      return 'Opened a lesson to create flashcards.';
    };

    const exportToFlashcards = async video => {
      const chMap = new Map((video.chapters || []).map(c => [c.index, c]));
      const lines = [`# ${video.title}\n\nChannel: ${video.channel || 'Video'} | Source: ${video.url || video.filePath || ''}\n`];
      let lastCh = -1;
      for (const seg of video.segments || []) {
        if (seg.chapterIndex && seg.chapterIndex !== lastCh && chMap.has(seg.chapterIndex)) {
          const ch = chMap.get(seg.chapterIndex);
          lines.push(`\n## ${ch.title} (${formatTs(ch.startSec)})\n`);
          lastCh = seg.chapterIndex;
        }
        lines.push(`[${formatTs(seg.startSec)}] ${seg.text}\n`);
      }
      return exportMarkdownToFlashcards(
        `${video.title.slice(0, 90)} — Video`,
        lines.join('\n'),
        `Turn the key ideas from "${video.title}" (${video.url || video.videoId}) into concise Q&A flashcards using video_transcript and quiz me on them.`,
        video.videoId,
      );
    };

    const exportClipsToFlashcards = async (video, clips) => {
      const lines = [`# ${video.title} — Saved Clips\n`];
      for (const c of clips) {
        lines.push(`## [${formatTs(c.startSec)}]`);
        lines.push(`> ${c.text}`);
        if (c.note) lines.push(`\nNote: ${c.note}`);
        lines.push('');
      }
      return exportMarkdownToFlashcards(
        `${video.title.slice(0, 82)} — Clips`,
        lines.join('\n'),
        `Turn these saved clips from "${video.title}" into Q&A flashcards:\n\n${lines.join('\n')}`,
        video.videoId,
      );
    };

    const button = (label, onClick, className = 'vles-btn') => {
      const b = el(doc, 'button', className, label);
      b.type = 'button';
      b.addEventListener('click', ev => { ev.preventDefault(); ev.stopPropagation(); onClick(b); });
      return b;
    };
    const actionButton = (label, busyLabel, run, className = 'vles-btn') => button(label, async node => {
      if (node.disabled) return;
      node.disabled = true;
      node.textContent = busyLabel;
      try { await run(); } catch (err) { if (!signal.aborted) say(errorText(err), 'error'); }
      finally { if (node.isConnected) { node.disabled = false; node.textContent = label; } }
    }, className);

    const teachPromptFor = v => `Teach me this video: "${v.title}" (${v.url || v.videoId}). Use video_transcript to read its transcript and chapters first, then guide me through the key concepts.`;

    function openTranscript(videoId, startSec = null) {
      ui.openVideoId = videoId;
      ui.openSec = startSec;
      noCaptionsOffer = null;
      if (closeReader) { closeReader(); closeReader = null; }
      closeReader = mountVideoReader({
        root,
        ctx,
        videoId,
        initialSec: startSec,
        signal,
        startLesson,
        sendToExistingLesson,
        exportToFlashcards,
        exportClipsToFlashcards,
        onOpenVideo: (nextId, nextSec) => openTranscript(nextId, nextSec),
        onLeave: () => {
          closeReader = null;
          ui.openVideoId = null;
          ui.openSec = null;
          if (!signal.aborted) { render(); void load().catch(() => {}); }
        },
      });
    }

    async function handleFetchResult(res) {
      noCaptionsOffer = null;
      if (res.kind === 'playlist' && res.playlist) {
        ui.expandedPlaylists.add(res.playlist.playlistId);
        await load();
        say(`Imported playlist “${res.playlist.title}” (${res.playlist.items.length} videos).`);
        return;
      }
      if (res.kind === 'no-captions') {
        noCaptionsOffer = { metadata: res.metadata, message: res.message };
        render();
        return;
      }
      const v = res.video || res;
      await load();
      openTranscript(v.videoId, null);
    }

    async function runCrossVideoSearch(q) {
      if (q.length < 2) { searchResults = null; render(); return; }
      try {
        const res = await ctx.call('videos-search', { query: q });
        if (!signal.aborted && searchQuery.trim() === q) {
          searchResults = res;
          render();
        }
      } catch (err) {
        if (!signal.aborted) say(errorText(err), 'error');
      }
    }

    // Home View
    function render() {
      if (signal.aborted || ui.openVideoId) return;
      root.className = 'vles';
      root.replaceChildren();

      // Smart top bar (YouTube video / playlist / local video path)
      const form = el(doc, 'form', 'vles-add');
      const input = el(doc, 'input', 'vles-input');
      input.type = 'text';
      input.placeholder = 'Paste a YouTube video, YouTube playlist URL, or local video path (e.g. C:\\...\\lecture.mp4)';
      input.setAttribute('aria-label', 'YouTube video, playlist URL, or local video file path');
      input.value = urlDraft;
      input.addEventListener('input', () => { urlDraft = input.value; });
      const fetchBtn = el(doc, 'button', 'vles-btn is-primary', 'Fetch');
      fetchBtn.type = 'submit';
      form.append(input, fetchBtn);
      form.addEventListener('submit', async ev => {
        ev.preventDefault();
        const url = urlDraft.trim();
        if (!url || fetchBtn.disabled) return;
        fetchBtn.disabled = true;
        fetchBtn.textContent = 'Fetching…';
        try {
          const res = await ctx.call('video-fetch', { url });
          urlDraft = '';
          await handleFetchResult(res);
        } catch (err) {
          say(errorText(err), 'error');
        } finally {
          if (fetchBtn.isConnected) { fetchBtn.disabled = false; fetchBtn.textContent = 'Fetch'; }
        }
      });
      root.append(form);
      root.append(el(doc, 'p', 'vles-hint', 'Paste a YouTube link, a playlist link, or the path to a local media file. Local files need Whisper.'));

      // Captionless video 1-click Whisper offer
      if (noCaptionsOffer) {
        const box = el(doc, 'div', 'vles-offer');
        const w = state && state.whisper;
        const msgEl = el(doc, 'div', 'vles-main', noCaptionsOffer.message);
        const acts = el(doc, 'div', 'vles-actions');
        if (w && w.installed) {
          acts.append(actionButton('Transcribe with Whisper', 'Transcribing…', async () => {
            const v = await ctx.call('video-transcribe', { url: noCaptionsOffer.metadata.url });
            noCaptionsOffer = null;
            await load();
            openTranscript(v.videoId, 0);
          }, 'vles-btn is-primary is-compact'));
        } else {
          acts.append(actionButton('Install local Whisper', 'Installing…', async () => {
            await ctx.call('whisper-install');
            await load();
          }, 'vles-btn is-primary is-compact'));
        }
        acts.append(button('Dismiss', () => { noCaptionsOffer = null; render(); }, 'vles-btn is-quiet'));
        box.append(msgEl, acts);
        root.append(box);
      }

      if (message) {
        const banner = el(doc, 'div', `vles-message${message.tone === 'error' ? ' is-error' : ''}`, message.text);
        banner.setAttribute('role', message.tone === 'error' ? 'alert' : 'status');
        root.append(banner);
      }
      if (!state) { root.append(el(doc, 'p', 'vles-empty', 'Loading videos…')); return; }

      // Local Whisper status / progress bar
      const w = state.whisper;
      if (w) {
        const wBar = el(doc, 'div', 'vles-whisper-bar');
        if (w.activeJob) {
          const pct = Math.max(5, Math.min(100, w.activeJob.progress || 5));
          wBar.append(
            el(doc, 'div', 'vles-whisper-text', `Whisper: ${w.activeJob.title} — ${w.activeJob.stage}`),
            (() => {
              const track = el(doc, 'div', 'vles-prog');
              const fill = el(doc, 'div', 'vles-prog-fill');
              fill.style.width = `${pct}%`;
              track.append(fill);
              return track;
            })(),
          );
        } else if (w.installing) {
          const pct = Math.max(5, Math.min(100, w.progress || 5));
          wBar.append(
            el(doc, 'div', 'vles-whisper-text', `Installing local Whisper: ${w.stage || 'working…'} (${pct}%)`),
            (() => {
              const track = el(doc, 'div', 'vles-prog');
              const fill = el(doc, 'div', 'vles-prog-fill');
              fill.style.width = `${pct}%`;
              track.append(fill);
              return track;
            })(),
          );
        } else if (w.installed) {
          const badge = w.gpuEnabled && w.gpuName ? `GPU: ${w.gpuName}` : 'CPU';
          wBar.append(el(doc, 'span', 'vles-meta', `Whisper is ready (${badge}).`));
        } else {
          const hint = w.gpuName
            ? `Install Whisper to transcribe videos on your ${w.gpuName}.`
            : 'Install Whisper to transcribe local files and YouTube videos without captions.';
          wBar.append(
            el(doc, 'span', 'vles-meta', w.error ? `Whisper install failed: ${w.error}` : hint),
            actionButton('Install local Whisper', 'Starting…', async () => {
              await ctx.call('whisper-install');
              await load();
            }, 'vles-btn'),
          );
        }
        root.append(wBar);
      }

      // "Where you left off" resume banner
      if (state.lastOpened) {
        const lo = state.lastOpened;
        const resume = el(doc, 'div', 'vles-resume');
        const info = el(doc, 'div', 'vles-main');
        const posText = lo.lastSec > 0 ? `at ${formatTs(lo.lastSec)}${lo.durationSec ? ` / ${formatTs(lo.durationSec)}` : ''}` : 'at the beginning';
        info.append(
          el(doc, 'div', 'vles-resume-label', 'Where you left off'),
          el(doc, 'div', 'vles-title', lo.title),
          el(doc, 'div', 'vles-meta', [lo.channel, posText].filter(Boolean).join(' · ')),
        );
        resume.append(info, button('Resume', () => openTranscript(lo.videoId, lo.lastSec || 0), 'vles-btn is-primary is-compact'));
        root.append(resume);
      }

      // Cross-video search bar (searches titles AND inside every saved transcript)
      if (state.videos.length > 0 || state.inboxVideos.length > 0) {
        const searchWrap = el(doc, 'div', 'vles-home-search');
        const sInput = el(doc, 'input', 'vles-input');
        sInput.type = 'search';
        sInput.placeholder = 'Search across all saved video transcripts or filter by title…';
        sInput.value = searchQuery;
        sInput.addEventListener('input', () => {
          searchQuery = sInput.value;
          win.clearTimeout(searchTimer);
          const q = searchQuery.trim();
          if (q.length < 2) { searchResults = null; render(); return; }
          searchTimer = win.setTimeout(() => void runCrossVideoSearch(q), 240);
        });
        searchWrap.append(sInput);
        root.append(searchWrap);
      }

      // Cross-video transcript hits
      if (searchResults && searchResults.query && searchQuery.trim().length >= 2) {
        const hitSec = el(doc, 'section', 'vles-section');
        hitSec.append(el(doc, 'h2', 'vles-heading', `Transcript matches for “${searchResults.query}” (${searchResults.total})`));
        if (!searchResults.hits.length) {
          hitSec.append(el(doc, 'p', 'vles-empty', 'No saved transcript mentions that phrase.'));
        } else {
          for (const h of searchResults.hits.slice(0, 25)) {
            const row = el(doc, 'div', 'vles-hit-row');
            const tsBtn = button(formatTs(h.startSec), () => openTranscript(h.videoId, h.startSec), 'vles-ts');
            const bodyCol = el(doc, 'div', 'vles-main');
            const t = el(doc, 'div', 'vles-title', h.title);
            t.addEventListener('click', () => openTranscript(h.videoId, h.startSec));
            bodyCol.append(t, el(doc, 'div', 'vles-meta', `…${h.excerpt}…`));
            row.append(tsBtn, bodyCol);
            hitSec.append(row);
          }
        }
        root.append(hitSec);
      }

      const qFilter = searchQuery.trim().toLowerCase();
      const matches = v => !qFilter || `${v.title} ${v.channel || ''} ${v.subject || ''}`.toLowerCase().includes(qFilter);

      // Playlists / Video Courses
      const playlists = (state.playlists || []).filter(p => !qFilter || p.title.toLowerCase().includes(qFilter) || (p.items || []).some(matches));
      if (playlists.length) {
        const plSec = el(doc, 'section', 'vles-section');
        plSec.append(el(doc, 'h2', 'vles-heading', `Playlists & Courses (${playlists.length})`));
        for (const pl of playlists) {
          const items = pl.items || [];
          const watchedCount = items.filter(i => i.watched).length;
          const fetchedCount = items.filter(i => i.fetched).length;
          const isOpen = ui.expandedPlaylists.has(pl.playlistId);

          const card = el(doc, 'div', 'vles-pl-card');
          const head = el(doc, 'div', 'vles-pl-head');
          const main = el(doc, 'div', 'vles-main');
          const t = el(doc, 'div', 'vles-title', `${isOpen ? '▾' : '▸'} ${pl.title}`);
          t.addEventListener('click', () => {
            if (isOpen) ui.expandedPlaylists.delete(pl.playlistId); else ui.expandedPlaylists.add(pl.playlistId);
            render();
          });
          main.append(t, el(doc, 'div', 'vles-meta', `${items.length} videos · ${fetchedCount} fetched · ${watchedCount}/${items.length} watched`));
          const prog = el(doc, 'div', 'vles-prog');
          const fill = el(doc, 'div', 'vles-prog-fill');
          fill.style.width = `${items.length ? Math.round((watchedCount / items.length) * 100) : 0}%`;
          prog.append(fill);
          main.append(prog);

          const acts = el(doc, 'div', 'vles-actions');
          acts.append(
            button(isOpen ? 'Hide lessons' : 'Show lessons', () => {
              if (isOpen) ui.expandedPlaylists.delete(pl.playlistId); else ui.expandedPlaylists.add(pl.playlistId);
              render();
            }),
            button('Remove', async () => {
              try { await ctx.call('playlist-remove', { playlistId: pl.playlistId }); await load(); } catch (err) { say(errorText(err), 'error'); }
            }, 'vles-btn is-quiet'),
          );
          head.append(main, acts);
          card.append(head);

          if (isOpen) {
            const list = el(doc, 'div', 'vles-pl-items');
            for (const item of items) {
              const row = el(doc, 'div', 'vles-pl-item');
              const num = el(doc, 'span', 'vles-meta vles-pl-num', item.watched ? '✓' : String(item.index));
              const name = el(doc, 'span', 'vles-pl-name', item.title);
              const metaBits = [item.durationSec ? formatTs(item.durationSec) : '', item.lastSec > 0 ? `at ${formatTs(item.lastSec)}` : ''].filter(Boolean);
              const metaEl = el(doc, 'span', 'vles-meta', metaBits.join(' · '));
              const btn = item.fetched
                ? button('Open', () => openTranscript(item.videoId, item.lastSec || 0), 'vles-btn')
                : actionButton('Fetch & study', 'Fetching…', async () => {
                  const res = await ctx.call('video-fetch', { url: item.url });
                  await handleFetchResult(res);
                }, 'vles-btn');
              row.append(num, name, metaEl, btn);
              list.append(row);
            }
            card.append(list);
          }
          plSec.append(card);
        }
        root.append(plSec);
      }

      // Saved video transcripts
      const saved = state.videos.filter(matches);
      const savedSec = el(doc, 'section', 'vles-section');
      savedSec.append(el(doc, 'h2', 'vles-heading', `Saved transcripts (${saved.length})`));
      if (!state.videos.length) {
        savedSec.append(el(doc, 'p', 'vles-empty', 'No fetched videos yet. Paste a YouTube link, playlist, or local .mp4 path above.'));
      } else if (!saved.length) {
        savedSec.append(el(doc, 'p', 'vles-empty', 'No saved videos match that title filter.'));
      }
      for (const v of saved) {
        const row = el(doc, 'div', 'vles-row');
        if (v.thumbnail) {
          const thumb = el(doc, 'img', 'vles-thumb');
          thumb.src = v.thumbnail;
          thumb.alt = '';
          thumb.loading = 'lazy';
          thumb.addEventListener('click', () => openTranscript(v.videoId, v.lastSec || 0));
          row.append(thumb);
        } else {
          const ph = el(doc, 'div', 'vles-thumb vles-thumb-local', v.source === 'file' ? 'MP4' : 'VID');
          ph.addEventListener('click', () => openTranscript(v.videoId, v.lastSec || 0));
          row.append(ph);
        }

        const main = el(doc, 'div', 'vles-main');
        const titleEl = el(doc, 'div', 'vles-title', `${v.watched ? '✓ ' : ''}${v.title}`);
        titleEl.addEventListener('click', () => openTranscript(v.videoId, v.lastSec || 0));
        const meta = [];
        if (v.channel) meta.push(v.channel);
        if (v.durationSec) meta.push(formatTs(v.durationSec));
        if (v.lastSec > 0 && !v.watched) meta.push(`at ${formatTs(v.lastSec)}`);
        if (v.chaptersCount) meta.push(`${v.chaptersCount} chapters`);
        if (v.clipsCount) meta.push(`${v.clipsCount} clip${v.clipsCount === 1 ? '' : 's'}`);
        if (v.transcribedBy && v.transcribedBy.startsWith('whisper')) meta.push('Whisper');
        else if (v.language && v.language.code) meta.push(v.language.code.toUpperCase());
        main.append(titleEl, el(doc, 'div', 'vles-meta', meta.join(' · ')));

        const actions = el(doc, 'div', 'vles-actions');
        actions.append(button('Read & watch', () => openTranscript(v.videoId, v.lastSec || 0)));
        if (v.chatId) actions.append(button('Open lesson', () => ctx.app.openSession(v.chatId)));
        actions.append(actionButton('Teach me', 'Starting…', () => startLesson(teachPromptFor(v), v.videoId), v.chatId ? 'vles-btn is-quiet' : 'vles-btn is-primary is-compact'));
        if (v.url || v.filePath) {
          actions.append(actionButton(v.source === 'file' ? 'File' : 'YouTube', 'Opening…', () => ctx.call('open-external', { url: v.url || v.filePath }), 'vles-btn is-quiet'));
        }
        actions.append(button('Remove', async () => {
          try { await ctx.call('video-remove', { videoId: v.videoId }); await load(); } catch (err) { say(errorText(err), 'error'); }
        }, 'vles-btn is-quiet'));
        row.append(main, actions);
        savedSec.append(row);
      }
      root.append(savedSec);

      // Library Inbox YouTube videos
      const inbox = (state.inboxVideos || []).filter(matches);
      if (inbox.length) {
        const inboxSec = el(doc, 'section', 'vles-section');
        inboxSec.append(el(doc, 'h2', 'vles-heading', `From your Library Inbox (${inbox.length})`));
        for (const v of inbox) {
          const row = el(doc, 'div', 'vles-row');
          const thumb = el(doc, 'img', 'vles-thumb');
          thumb.src = `https://i.ytimg.com/vi/${v.videoId}/hqdefault.jpg`;
          thumb.alt = '';
          thumb.loading = 'lazy';
          const main = el(doc, 'div', 'vles-main');
          main.append(el(doc, 'div', 'vles-title', v.title), el(doc, 'div', 'vles-meta', v.from || 'Library Inbox'));
          const actions = el(doc, 'div', 'vles-actions');
          actions.append(actionButton('Fetch & study', 'Fetching…', async () => {
            const res = await ctx.call('video-fetch', { url: v.url });
            await handleFetchResult(res);
          }, 'vles-btn'));
          actions.append(actionButton('YouTube', 'Opening…', () => ctx.call('open-external', { url: v.url }), 'vles-btn is-quiet'));
          row.append(thumb, main, actions);
          inboxSec.append(row);
        }
        root.append(inboxSec);
      }

      // Local video files found in Documents/Learning Library
      const localVids = (state.localLibraryVideos || []).filter(matches);
      if (localVids.length) {
        const locSec = el(doc, 'section', 'vles-section');
        const headRow = el(doc, 'div', 'vles-sec-row');
        headRow.append(
          el(doc, 'h2', 'vles-heading', `Local videos in your Library (${localVids.length})`),
          button(ui.showLocalVideos ? 'Hide' : 'Show', () => { ui.showLocalVideos = !ui.showLocalVideos; render(); }, 'vles-btn is-quiet'),
        );
        locSec.append(headRow);
        if (ui.showLocalVideos || qFilter) {
          for (const lv of localVids.slice(0, 40)) {
            const row = el(doc, 'div', 'vles-row');
            const ph = el(doc, 'div', 'vles-thumb vles-thumb-local', lv.ext.toUpperCase());
            const main = el(doc, 'div', 'vles-main');
            main.append(el(doc, 'div', 'vles-title', lv.title), el(doc, 'div', 'vles-meta', `${lv.subject} · ${lv.sizeMb} MB`));
            const actions = el(doc, 'div', 'vles-actions');
            actions.append(actionButton(
              w && w.installed ? 'Transcribe & study' : 'Install Whisper first',
              'Transcribing…',
              async () => {
                if (!w || !w.installed) {
                  await ctx.call('whisper-install');
                  await load();
                  say('Installing local Whisper… once ready, click Transcribe & study again.');
                  return;
                }
                const v = await ctx.call('video-transcribe', { filePath: lv.filePath });
                await load();
                openTranscript(v.videoId, 0);
              },
              'vles-btn',
            ));
            row.append(ph, main, actions);
            locSec.append(row);
          }
        }
        root.append(locSec);
      }
    }

    const refresh = () => load().catch(err => { if (!signal.aborted) say(errorText(err), 'error'); });
    refreshers.add(refresh);
    if (ui.openVideoId) openTranscript(ui.openVideoId, ui.openSec); else render();
    void refresh();
    return () => {
      refreshers.delete(refresh);
      win.clearTimeout(messageTimer);
      win.clearTimeout(searchTimer);
      if (closeReader) closeReader();
      root.remove();
    };
  };

  registrations.push(ctx.registerView({ id: 'videos', name: 'Video Lessons', mount: mountView }));
  registrations.push(ctx.registerAction({ id: 'open', name: 'Video Lessons', icon: videoIcon, run: () => ctx.app.openView('videos') }));
  registrations.push(ctx.placeAction({ id: 'open-sidebar', actionId: 'open', location: 'sidebar' }));
  registrations.push(ctx.onNotification(ev => { if ((!ev.pluginId || ev.pluginId === ctx.manifest.id) && ev.topic === 'changed') refreshAll(); }));
  registrations.push(ctx.onResync(refreshAll));

  for (const toolName of ['video_list', 'video_transcript', 'video_search']) {
    registrations.push(ctx.registerToolRenderer({
      toolName,
      mount(container, tool) {
        const doc = container.ownerDocument;
        const line = el(doc, 'div', 'vles-tool');
        const details = tool.output && typeof tool.output === 'object' ? tool.output : null;
        if (tool.state === 'output-error') line.textContent = `Video Lessons: ${tool.errorText || 'failed'}`;
        else if (details && typeof details.summary === 'string') line.textContent = `Video Lessons: ${details.summary}`;
        else line.textContent = 'Video Lessons: fetching transcript…';
        container.append(line);
        return () => line.remove();
      },
    }));
  }

  const dispose = () => {
    for (const u of registrations.splice(0).reverse()) {
      try { if (typeof u === 'function') u(); else if (u && u.dispose) u.dispose(); } catch { /* ignore */ }
    }
    refreshers.clear();
  };
  ctx.cleanup(dispose);
  return dispose;
}
