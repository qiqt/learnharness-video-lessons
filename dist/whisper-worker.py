# Local GPU/CPU Whisper transcription worker for LearnHarness Video Lessons plugin.
# Uses faster-whisper (CPU int8, or CUDA float16 when enabled) and yt-dlp for
# captionless YouTube videos, and reads local video/audio files directly via PyAV.
import glob
import json
import os
import shutil
import subprocess
import sys
import tempfile


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def setup_cuda_dlls():
    if sys.platform != "win32":
        return []
    dirs = []
    handles = []
    for sp in sys.path:
        if sp and os.path.isdir(sp):
            for pat in ("nvidia/*/bin", "nvidia/*/lib", "ctranslate2"):
                for found in glob.glob(os.path.join(sp, pat)):
                    if os.path.isdir(found):
                        dirs.append(found)
    existing = os.environ.get("PATH", "")
    for d in dict.fromkeys(dirs):
        if d not in existing:
            existing = d + os.pathsep + existing
        if hasattr(os, "add_dll_directory"):
            try:
                handles.append(os.add_dll_directory(d))
            except OSError:
                pass
    os.environ["PATH"] = existing
    return handles


def check_cuda():
    import ctranslate2

    if "float16" not in ctranslate2.get_supported_compute_types("cuda"):
        raise RuntimeError("Whisper needs an NVIDIA GPU that supports float16.")


def detect_device(want):
    if want == "cpu":
        return "cpu", "int8"
    try:
        check_cuda()
        return "cuda", "float16"
    except Exception:
        pass
    return "cpu", "int8"


def download_youtube_audio(url, tmp_dir):
    out_tpl = os.path.join(tmp_dir, "audio.%(ext)s")
    yt_dlp_exe = os.path.join(os.path.dirname(sys.executable), "yt-dlp.exe" if sys.platform == "win32" else "yt-dlp")
    cmd = [yt_dlp_exe if os.path.exists(yt_dlp_exe) else sys.executable]
    if not os.path.exists(yt_dlp_exe):
        cmd += ["-m", "yt_dlp"]
    cmd += [
        "-f", "bestaudio[ext=m4a]/bestaudio/best",
        "--no-playlist",
        "--no-warnings",
        "-o", out_tpl,
        url,
    ]
    emit({"stage": "Downloading audio from YouTube…", "progress": 8})
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(f"yt-dlp failed: {(proc.stderr or proc.stdout or '').strip()[:300]}")
    files = [os.path.join(tmp_dir, f) for f in os.listdir(tmp_dir) if f.startswith("audio.")]
    if not files:
        raise RuntimeError("yt-dlp did not produce an audio file.")
    return files[0]


def decode_audio_16k(audio_path):
    """Decode any audio/video file to 16kHz mono float32 numpy array.
    Avoids faster-whisper's PyAV 16 incompatibility (removed metadata_errors kwarg)."""
    import numpy as np

    try:
        import av
        resampler = av.audio.resampler.AudioResampler(format="fltp", layout="mono", rate=16000)
        chunks = []
        with av.open(audio_path) as container:
            audio_streams = [s for s in container.streams if s.type == "audio"]
            if not audio_streams:
                raise RuntimeError("No audio stream found in media file.")
            stream = audio_streams[0]
            for frame in container.decode(stream):
                for resampled in resampler.resample(frame):
                    arr = resampled.to_ndarray()
                    chunks.append(arr.reshape(-1))
            for resampled in resampler.resample(None):
                chunks.append(resampled.to_ndarray().reshape(-1))
        if chunks:
            return np.concatenate(chunks).astype(np.float32, copy=False)
        return np.zeros(0, dtype=np.float32)
    except Exception:
        # Fallback to system ffmpeg if PyAV cannot open a container
        proc = subprocess.run(
            ["ffmpeg", "-nostdin", "-threads", "0", "-i", audio_path, "-f", "s16le", "-ac", "1", "-acodec", "pcm_s16le", "-ar", "16000", "-"],
            capture_output=True,
        )
        if proc.returncode != 0:
            raise RuntimeError(f"Could not decode audio: {(proc.stderr or b'').decode('utf-8', 'ignore')[:300]}")
        return np.frombuffer(proc.stdout, dtype=np.int16).astype(np.float32) / 32768.0


def transcribe(audio, models_dir, model_size, device, compute_type, lang):
    from faster_whisper import WhisperModel

    emit({"stage": f"Loading Whisper ({model_size} on {device.upper()})…", "progress": 18})
    model = WhisperModel(model_size, device=device, compute_type=compute_type, download_root=models_dir)
    emit({"stage": f"Transcribing on {device.upper()}…", "progress": 25})
    segments, info = model.transcribe(
        audio,
        language=lang,
        vad_filter=True,
        vad_parameters={"min_silence_duration_ms": 500},
        beam_size=5,
    )
    duration = float(info.duration or 0)
    cues = []
    last_pct = 25
    for seg in segments:
        text = (seg.text or "").strip()
        if text:
            cues.append({
                "startSec": round(float(seg.start), 2),
                "durSec": round(max(0.2, float(seg.end) - float(seg.start)), 2),
                "text": text,
            })
        if duration > 0:
            pct = min(98, 25 + int((float(seg.end) / duration) * 73))
            if pct >= last_pct + 4:
                last_pct = pct
                emit({"stage": f"Transcribing on {device.upper()} ({pct}%)…", "progress": pct})
    return duration, info.language or lang or "en", cues


def main():
    if len(sys.argv) < 2:
        raise SystemExit("Usage: whisper-worker.py <json-config-path>")
    if sys.argv[1] == "--check-cuda":
        dll_handles = setup_cuda_dlls()  # Keep the directories registered during the check.
        check_cuda()
        return
    with open(sys.argv[1], "r", encoding="utf-8") as fh:
        cfg = json.load(fh)

    models_dir = cfg["modelsDir"]
    model_size = cfg.get("modelSize") or "small"
    want_device = (cfg.get("device") or "cpu").lower()
    lang = cfg.get("lang") or None
    source = cfg["source"]  # "file" | "youtube"
    target = cfg["target"]  # local path or YouTube URL

    dll_handles = setup_cuda_dlls() if want_device == "cuda" else []
    device, compute_type = detect_device(want_device)

    tmp_dir = None
    audio_path = target
    try:
        if source == "youtube":
            tmp_dir = tempfile.mkdtemp(prefix="vles-yt-")
            audio_path = download_youtube_audio(target, tmp_dir)
        elif not os.path.exists(audio_path):
            raise FileNotFoundError(f"File not found: {audio_path}")

        emit({"stage": "Decoding audio…", "progress": 15})
        audio_np = decode_audio_16k(audio_path)
        if audio_np.size == 0:
            raise RuntimeError("No audio samples decoded from this video.")

        try:
            duration, detected_lang, cues = transcribe(audio_np, models_dir, model_size, device, compute_type, lang)
        except Exception:
            if device != "cuda":
                raise
            device, compute_type = "cpu", "int8"
            emit({"stage": "Retrying on the CPU…", "progress": 18})
            duration, detected_lang, cues = transcribe(audio_np, models_dir, model_size, device, compute_type, lang)

        emit({
            "done": True,
            "device": device,
            "language": detected_lang,
            "durationSec": int(round(duration)),
            "cues": cues,
        })
    finally:
        if tmp_dir:
            shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        if sys.argv[1:] == ["--check-cuda"]:
            sys.stderr.write(str(exc) + "\n")
        emit({"error": str(exc)})
        sys.exit(1)
