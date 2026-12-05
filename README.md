# Video Lessons for LearnHarness

Watch a video next to its transcript. Click a timestamp to jump back, save a passage with a note, or attach a frame to a lesson. You can import YouTube playlists, search saved transcripts, and pick up where you left off.

## Install

1. Open **Settings → Community plugins** in LearnHarness and copy the plugins folder path.
2. Download the [Video Lessons release ZIP](https://github.com/qiqt/learnharness-video-lessons/releases/latest) and extract it into that folder, or clone this repository into it as `video-lessons`.
3. Check that the manifest is at `video-lessons/dist/manifest.json`. Turn on **Community plugins** if needed, click **Refresh**, and enable **Video Lessons**.

There is no build step. When updating, replace `dist/`, keep `data/`, and restart LearnHarness. Tested with LearnHarness 0.8.0 on Windows.

## Use it

- Paste a YouTube video or playlist link in **Video Lessons**. YouTube supplies the captions when they're available.
- Select transcript text to save a clip or ask about it in a lesson. **Capture frame** can use a YouTube preview image when an exact frame is unavailable.
- Use **Save to Library** to write a Markdown copy to one of your Library's subject folders.

## Requirements

The ZIP is ready to install in LearnHarness. Watching YouTube, reading available captions, and saving clips and notes use the app and an internet connection. Those features need no separate runtime, model download, or API key. The plugin uses JavaScript in LearnHarness and reads captions from YouTube.

To transcribe a local file or a YouTube video without captions, install Whisper from the plugin. You need Python 3.10 or later. The installer downloads `faster-whisper` and `yt-dlp`, and the first transcription downloads the Whisper `small` model. Transcription runs on the CPU or a supported NVIDIA GPU. FFmpeg is a separate optional install for frame capture and files the built-in decoder cannot read. Local files over 60 MB open in your system player.

If you use a transcript or frame in a lesson, LearnHarness uses the model you've configured for lessons.

## Tests

Run `node tests/video.test.cjs` and `node tests/e2e-browser.mjs` with Node.js 22 or later. These tests use live YouTube videos and playlists. Set `CHROME_PATH` if Chrome is installed somewhere other than the default Windows location.

Run `node pack.cjs` on Windows to make an install ZIP. Saved transcripts, notes and models live in `data/`.
