# Video Lessons for LearnHarness

Watch a video next to its transcript. Click a timestamp to jump back, save a passage with a note, or attach a frame to a lesson. You can import YouTube playlists, search saved transcripts, and pick up where you left off.

## Install

1. Open **Settings → Community plugins** in LearnHarness and copy the plugins folder path.
2. Download the [Video Lessons release ZIP](https://github.com/qiqt/learnharness-video-lessons/releases/latest) and extract it into that folder, or clone this repository into it as `video-lessons`.
3. Check that the manifest is at `video-lessons/dist/manifest.json`. Turn on **Community plugins** if needed, click **Refresh**, and enable **Video Lessons**.

There is no build step. When updating, replace `dist/`, keep `data/`, and restart LearnHarness. Tested with LearnHarness 0.8.0 on Windows.

## Use it

- Paste a YouTube video or playlist link in **Video Lessons**. YouTube supplies the captions when they're available.
- Paste the path to a local video or audio file, or open one from your Library. You can play it right away and add a transcript later.
- Select transcript text to save a clip or ask about it in a lesson. **Capture frame** can use a YouTube preview image when an exact frame is unavailable.
- Use **Save to Library** to write a Markdown copy to one of your Library's subject folders.

## Requirements

The ZIP is ready to install in LearnHarness. Playing local files, watching YouTube, and reading available YouTube captions need no separate runtime, model download, or API key. YouTube requires an internet connection. Local files over 60 MB and formats the built-in player cannot decode can be opened in your system player.

To add a transcript, choose **Transcribe with Whisper**. If Whisper is missing, choose **Install Whisper** first. You need Python 3.10 or later. Setup downloads `faster-whisper` and `yt-dlp`, and the first transcription downloads the Whisper `small` model from Hugging Face.

Whisper runs on the CPU by default. To use a supported NVIDIA GPU, choose **Enable GPU (CUDA)** on the Video Lessons home screen after installing Whisper. That step downloads the CUDA libraries. FFmpeg is optional for frame capture and for transcribing files that Whisper's built-in decoder cannot read.

If you use a transcript or frame in a lesson, LearnHarness uses the model you've configured for lessons.

## Tests

Run `node --test tests/whisper.test.cjs`, `node tests/video.test.cjs`, and `node tests/e2e-browser.mjs` with Node.js 22 or later. The video and browser tests use live YouTube videos and playlists. Set `CHROME_PATH` if Chrome is installed somewhere other than the default Windows location.

Run `node pack.cjs` on Windows to make an install ZIP. Saved transcripts, notes and models live in `data/`.
