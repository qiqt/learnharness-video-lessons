# Video Lessons for LearnHarness

Watch a video next to its transcript. Click a timestamp to jump back, save a passage with a note, or attach a frame to a lesson. You can import YouTube playlists, search saved transcripts, and pick up where you left off.

## Install

1. Open **Settings → Community plugins** in LearnHarness and copy the plugins folder path.
2. Clone this repository into that folder as `video-lessons`. If you downloaded a ZIP, rename the extracted folder to `video-lessons`.
3. Check that the manifest is at `video-lessons/dist/manifest.json`. Turn on **Community plugins** if needed, click **Refresh**, and enable **Video Lessons**.

There is no build step. When updating, replace `dist/`, keep `data/`, and restart LearnHarness. Tested with LearnHarness 0.8.0 on Windows.

## Use it

- Paste a YouTube video or playlist link in **Video Lessons**. YouTube supplies the captions when they're available.
- Select transcript text to save a clip or ask about it in a lesson. **Capture frame** can use a YouTube preview image when an exact frame is unavailable.
- Use **Save to Library** to write a Markdown copy to one of your Library's subject folders.

For files on your computer or YouTube videos without captions, install Whisper from the plugin. It needs Python 3.10 or later and downloads its tools and model files. It can run on the CPU or with a supported NVIDIA GPU. FFmpeg helps with frame capture and media that Whisper cannot read directly. YouTube downloads still need internet access. Files over 60 MB open in your system player.

## Tests

Run `node tests/video.test.cjs` and `node tests/e2e-browser.mjs` with Node.js 22 or later. These tests use live YouTube videos and playlists. Set `CHROME_PATH` if Chrome is installed somewhere other than the default Windows location.

Run `node pack.cjs` on Windows to make an install ZIP. Saved transcripts, notes and models live in `data/`.
