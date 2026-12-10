"""Narrate a batch of texts with Kokoro (open-source, Apache 2.0, runs on CPU).

Input  (JSON file): {"voice": "af_heart", "speed": 1.0, "items": [{"id": "intro", "text": "...", "out": "/abs/intro.wav"}]}
Output (stdout JSON): {"items": [{"id", "out", "duration", "sentences": [{"text", "start", "end"}]}]}

Each text is synthesised sentence by sentence so the video gets exact caption timings.
"""
import json
import os
import re
import sys

import numpy as np
import soundfile as sf
from kokoro_onnx import Kokoro

SR = 24000
SENTENCE_GAP = 0.22  # seconds of silence between sentences
LEAD_IN = 0.15
TAIL = 0.45


def split_sentences(text: str):
    text = re.sub(r"\s+", " ", text).strip()
    parts = re.split(r"(?<=[.!?])\s+(?=[A-Z0-9\"'“])", text)
    out = []
    for p in parts:
        p = p.strip()
        if not p:
            continue
        # Very long sentences make captions unreadable; split on commas/semicolons.
        if len(p) > 170:
            chunks = re.split(r"(?<=[,;:])\s+", p)
            buf = ""
            for c in chunks:
                if len(buf) + len(c) > 150 and buf:
                    out.append(buf.strip())
                    buf = c
                else:
                    buf = f"{buf} {c}".strip()
            if buf:
                out.append(buf.strip())
        else:
            out.append(p)
    return out


def envelope(wav, fps=30):
    """Loudness per video frame (0..1) so the host orb can move with the voice."""
    hop = SR // fps
    n = len(wav) // hop + 1
    rms = np.array([float(np.sqrt(np.mean(np.square(wav[i * hop:(i + 1) * hop])))) if i * hop < len(wav) else 0.0 for i in range(n)])
    ref = float(np.percentile(rms[rms > 0.005], 95)) if np.any(rms > 0.005) else 1.0
    lv = np.clip(rms / (ref or 1.0), 0, 1)
    # Light smoothing: fast attack, slower release, like a VU meter.
    out, prev = [], 0.0
    for v in lv:
        prev = v if v > prev else prev * 0.75 + v * 0.25
        out.append(round(prev, 3))
    return out


def main():
    job = json.load(open(sys.argv[1], encoding="utf8"))
    model_dir = os.environ.get("KOKORO_MODEL_DIR", "models")
    kokoro = Kokoro(os.path.join(model_dir, "kokoro-v1.0.onnx"), os.path.join(model_dir, "voices-v1.0.bin"))
    voice = job.get("voice", "af_heart")
    speed = float(job.get("speed", 1.0))
    results = []
    for item in job["items"]:
        audio = [np.zeros(int(SR * LEAD_IN), dtype=np.float32)]
        t = LEAD_IN
        sentences = []
        for s in split_sentences(item["text"]):
            samples, sr = kokoro.create(s, voice=voice, speed=speed, lang="en-us")
            assert sr == SR, sr
            samples = samples.astype(np.float32)
            dur = len(samples) / SR
            sentences.append({"text": s, "start": round(t, 3), "end": round(t + dur, 3)})
            audio.append(samples)
            audio.append(np.zeros(int(SR * SENTENCE_GAP), dtype=np.float32))
            t += dur + SENTENCE_GAP
        audio.append(np.zeros(int(SR * TAIL), dtype=np.float32))
        wav = np.concatenate(audio)
        # Gentle loudness normalisation to about -16 LUFS-ish peak level.
        peak = float(np.max(np.abs(wav))) or 1.0
        wav = wav * (0.89 / peak)
        os.makedirs(os.path.dirname(item["out"]), exist_ok=True)
        sf.write(item["out"], wav, SR)
        results.append({
            "id": item["id"], "out": item["out"], "duration": round(len(wav) / SR, 3),
            "sentences": sentences, "levels": envelope(wav),
        })
        print(f"tts: {item['id']} {len(wav) / SR:.1f}s", file=sys.stderr)
    json.dump({"items": results}, sys.stdout)


if __name__ == "__main__":
    main()
