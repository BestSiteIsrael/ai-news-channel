"""Caption timing check: transcribe a rendered video's audio and compare with the caption timings.

Usage: python tools/caption_check.py <audio.wav (16 kHz mono)> <expected.json> [out.json]
expected.json: {"words": [{"w": "Click", "t": 12.34}, ...]}  (t = when the caption shows the word, seconds)
Prints one JSON line: {"heard": n, "expected": n, "matched": n, "median": s, "p95": s, "max": s, "within150ms": ratio}
"""
import json
import re
import sys
from difflib import SequenceMatcher

import numpy as np
import soundfile as sf


def norm(w):
    return re.sub(r"[^a-z0-9]", "", w.lower())


def main():
    wav, sr = sf.read(sys.argv[1], dtype="float32")
    if wav.ndim > 1:
        wav = wav.mean(axis=1)
    exp = json.load(open(sys.argv[2], encoding="utf8"))["words"]
    from faster_whisper import WhisperModel
    m = WhisperModel("base.en", device="cpu", compute_type="int8")
    segs, _ = m.transcribe(wav, language="en", word_timestamps=True, vad_filter=False)
    heard = [(w.word.strip(), w.start) for s in segs for w in (s.words or [])]
    a = [norm(x["w"]) for x in exp]
    b = [norm(w) for w, _ in heard]
    diffs = []
    for tag, i1, i2, j1, j2 in SequenceMatcher(None, a, b, autojunk=False).get_opcodes():
        if tag == "equal":
            for k in range(i2 - i1):
                if a[i1 + k]:
                    diffs.append(heard[j1 + k][1] - exp[i1 + k]["t"])
    d = np.abs(np.array(diffs)) if diffs else np.array([np.inf])
    out = {
        "heard": len(heard), "expected": len(exp), "matched": len(diffs),
        "matchedRatio": round(len(diffs) / max(1, len(exp)), 3),
        "meanSigned": round(float(np.mean(diffs)), 3) if diffs else None,
        "median": round(float(np.median(d)), 3), "p95": round(float(np.percentile(d, 95)), 3), "max": round(float(np.max(d)), 3),
        "within150ms": round(float(np.mean(d <= 0.15)), 3), "within300ms": round(float(np.mean(d <= 0.30)), 3),
    }
    if len(sys.argv) > 3:
        json.dump(out, open(sys.argv[3], "w"))
    print(json.dumps(out))


if __name__ == "__main__":
    main()
