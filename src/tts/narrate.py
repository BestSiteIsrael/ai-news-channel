"""Narrate script items and return word-level timings.

Engines, tried in order (config/channel.json -> voice.engines):
  gemini     Gemini TTS (natural, steerable by a style prompt; uses GEMINI_API_KEY)
  chatterbox open source (MIT), expressive, CPU
  kokoro     open source (Apache 2.0), fast, CPU

Word timings come from faster-whisper alignment of the generated audio against the script,
so captions follow the voice word by word whatever engine produced it.

Input  (JSON file): {"engines": [...], "voice": {...}, "items": [{"id", "text", "out"}]}
Output (stdout JSON): {"items": [{"id", "out", "duration", "engine", "words": [{"w","start","end"}], "levels": [...]}]}
"""
import base64
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request

import numpy as np
import soundfile as sf

SR = 24000
LEAD_IN, TAIL = 0.12, 0.45


def log(*a):
    print(*a, file=sys.stderr, flush=True)


def record_usage(model, kind, status, ok, attempt, ms, usage=None, error=None):
    """Append one line to the shared usage ledger (see src/lib/usage.ts)."""
    path = os.environ.get("USAGE_LOG")
    if not path:
        return
    u = usage or {}
    entry = {
        "ts": time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + "Z",
        "episode": os.environ.get("PIPELINE_EPISODE"),
        "stage": os.environ.get("PIPELINE_STAGE", "voice"),
        "provider": "gemini", "model": model, "kind": kind, "status": status, "ok": ok, "attempt": attempt, "ms": ms,
        "promptTokens": u.get("promptTokenCount"), "outputTokens": u.get("candidatesTokenCount"),
        "thoughtTokens": u.get("thoughtsTokenCount"), "totalTokens": u.get("totalTokenCount"),
        "error": error[:300] if error else None,
    }
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "a", encoding="utf8") as f:
        f.write(json.dumps({k: v for k, v in entry.items() if v is not None}) + "\n")


def gemini_allowed():
    if os.environ.get("GEMINI_FORBIDDEN") == "1":
        raise RuntimeError("Gemini call blocked: this command must run from saved assets only")


def sentences(text):
    text = re.sub(r"\s+", " ", text).strip()
    return [s.strip() for s in re.split(r"(?<=[.!?])\s+(?=[A-Z0-9\"'“])", text) if s.strip()]


def resample(x, sr_from, sr_to=SR):
    if sr_from == sr_to:
        return x.astype(np.float32)
    n = int(len(x) * sr_to / sr_from)
    return np.interp(np.linspace(0, len(x) - 1, n), np.arange(len(x)), x).astype(np.float32)


def decode_audio(raw, mime):
    """Gemini returns raw 16-bit PCM (audio/L16;rate=24000) or, on newer models, a container format."""
    if raw[:4] == b"RIFF" or raw[:4] == b"OggS" or raw[:4] == b"fLaC" or "wav" in mime or "ogg" in mime or "flac" in mime:
        import io
        data, sr = sf.read(io.BytesIO(raw), dtype="float32")
        if data.ndim > 1:
            data = data.mean(axis=1)
        return resample(data, sr)
    if raw[:3] == b"ID3" or "mpeg" in mime or "mp3" in mime:
        import subprocess
        pcm = subprocess.run(["ffmpeg", "-v", "error", "-i", "pipe:0", "-f", "s16le", "-ac", "1", "-ar", str(SR), "pipe:1"],
                             input=raw, capture_output=True, check=True).stdout
        return np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0
    m = re.search(r"rate=(\d+)", mime)
    pcm = np.frombuffer(raw[: len(raw) // 2 * 2], dtype="<i2").astype(np.float32) / 32768.0
    return resample(pcm, int(m.group(1)) if m else 24000)


# ---------------------------------------------------------------- Gemini TTS
class Gemini:
    name = "gemini"
    base = "https://generativelanguage.googleapis.com/v1beta"

    def __init__(self, cfg):
        self.key = os.environ.get("GEMINI_API_KEY", "")
        if not self.key:
            raise RuntimeError("GEMINI_API_KEY not set")
        self.voice = cfg.get("geminiVoice", "Charon")
        self.style = cfg.get("geminiStyle", "")
        self.models = self._models(cfg.get("geminiModels", []))
        if not self.models:
            raise RuntimeError("no Gemini TTS model available")
        log(f"gemini tts models: {self.models}")

    def _models(self, preferred):
        try:
            gemini_allowed()
            t0 = time.time()
            data = json.load(urllib.request.urlopen(f"{self.base}/models?key={self.key}&pageSize=300", timeout=30))
            record_usage("-", "list-models", 200, True, 0, int((time.time() - t0) * 1000))
            avail = [m["name"].split("/")[-1] for m in data.get("models", []) if "tts" in m["name"]]
        except Exception as e:
            log(f"gemini list models failed: {e}")
            avail = []
        ordered = [m for m in preferred if m in avail]
        # Newest flash TTS models first for anything not pinned in the config.
        rest = sorted([m for m in avail if m not in ordered and "flash" in m],
                      key=lambda n: ([-int(x) for x in re.findall(r"\d+", n)[:2]], "lite" in n, "preview" in n))
        return ordered + rest

    def synth(self, text):
        body = {
            "contents": [{"parts": [{"text": text}]}],
            "generationConfig": {
                "responseModalities": ["AUDIO"],
                "speechConfig": {"voiceConfig": {"prebuiltVoiceConfig": {"voiceName": self.voice}}},
            },
        }
        last = None
        for model in list(self.models):
            # Gemini 3.8 TTS reads a style prefix aloud instead of following it, so it gets the bare text.
            styled = self.style and not model.startswith("gemini-3.8")
            body["contents"][0]["parts"][0]["text"] = f"{self.style}: {text}" if styled else text
            for attempt in range(3):
                t0 = time.time()
                try:
                    gemini_allowed()
                    req = urllib.request.Request(f"{self.base}/models/{model}:generateContent?key={self.key}",
                                                 data=json.dumps(body).encode(), headers={"content-type": "application/json"})
                    res = json.load(urllib.request.urlopen(req, timeout=300))
                    record_usage(model, "tts", 200, True, attempt, int((time.time() - t0) * 1000), res.get("usageMetadata"))
                    part = next(p for p in res["candidates"][0]["content"]["parts"] if "inlineData" in p)["inlineData"]
                    self.last_model = model
                    return decode_audio(base64.b64decode(part["data"]), part.get("mimeType", ""))
                except urllib.error.HTTPError as e:
                    full = e.read().decode()
                    msg = full[:300]
                    # The quota that was hit (per minute / per day) is deep in the error details.
                    qid = re.findall(r'"quotaId":\s*"([^"]+)"', full)
                    record_usage(model, "tts", e.code, False, attempt, int((time.time() - t0) * 1000), error=(f"{','.join(qid)} " if qid else "") + msg)
                    if qid:
                        msg = f"[{','.join(qid)}] " + msg
                    last = f"{model} HTTP {e.code}: {msg}"
                    log(f"gemini {last}")
                    daily = "perday" in msg.lower().replace(" ", "")
                    if e.code == 429 and not daily and attempt < 2:
                        time.sleep(35)
                        continue
                    if e.code in (429, 404, 400):
                        if model in self.models and (e.code != 429 or daily or attempt == 2):
                            self.models.remove(model)  # quota gone or model unusable today
                        break
                    if e.code >= 500 and attempt < 2:
                        time.sleep(10)
                        continue
                    break
                except Exception as e:
                    if "Gemini call blocked" in str(e):
                        raise
                    record_usage(model, "tts", 0, False, attempt, int((time.time() - t0) * 1000), error=str(e))
                    last = f"{model}: {e}"
                    log(f"gemini {last}")
                    if attempt < 2:
                        time.sleep(5)
                        continue
                    break
        raise RuntimeError(f"gemini tts failed: {last}")


# ---------------------------------------------------------------- Chatterbox
class Chatterbox:
    name = "chatterbox"

    def __init__(self, cfg):
        # Installed by the produce workflow (its own step, so numpy stays consistent).
        from chatterbox.tts import ChatterboxTTS
        import perth
        if getattr(perth, "PerthImplicitWatermarker", None) is None:
            # resemble-perth's neural watermarker needs pkg_resources (setuptools<81); without it
            # the class is None and model loading crashes. Fall back to its no-op watermarker.
            log("chatterbox: perth watermarker unavailable, using DummyWatermarker")
            perth.PerthImplicitWatermarker = perth.DummyWatermarker
        self.m = ChatterboxTTS.from_pretrained(device="cpu")
        self.exag = float(cfg.get("chatterboxExaggeration", 0.6))

    def synth(self, text):
        # Chatterbox truncates long inputs, so generate sentence by sentence.
        parts = []
        for s in sentences(text):
            w = self.m.generate(s, exaggeration=self.exag, cfg_weight=0.5).squeeze().cpu().numpy()
            parts += [resample(w, self.m.sr), np.zeros(int(SR * 0.18), dtype=np.float32)]
        return np.concatenate(parts)


# ---------------------------------------------------------------- Kokoro
class Kokoro:
    name = "kokoro"

    def __init__(self, cfg):
        from kokoro_onnx import Kokoro as K
        d = os.environ.get("KOKORO_MODEL_DIR", "models")
        self.k = K(os.path.join(d, "kokoro-v1.0.onnx"), os.path.join(d, "voices-v1.0.bin"))
        self.voice = cfg.get("kokoroVoice", "am_michael")

    @staticmethod
    def speakable(s):
        for a, b in [(r"\bGPT-(\d)", r"G P T \1"), (r"\bGPT\b", "G P T"), (r"\bLLMs\b", "L L Ms"), (r"\bLLM\b", "L L M"),
                     (r"\bAPIs\b", "A P Is"), (r"\bAPI\b", "A P I"), (r"\bGPUs?\b", "G P U"), (r"\bAI\b", "A I"),
                     (r"%", " percent"), (r"&", " and ")]:
            s = re.sub(a, b, s)
        return s

    def synth(self, text):
        parts = []
        for s in sentences(text):
            x, sr = self.k.create(self.speakable(s), voice=self.voice, speed=1.0, lang="en-us")
            parts += [resample(x, sr), np.zeros(int(SR * 0.2), dtype=np.float32)]
        return np.concatenate(parts)


ENGINES = {"gemini": Gemini, "chatterbox": Chatterbox, "kokoro": Kokoro}


# ---------------------------------------------------------------- timing
_whisper = None


def whisper_words(wav):
    global _whisper
    try:
        if _whisper is None:
            from faster_whisper import WhisperModel
            _whisper = WhisperModel(os.environ.get("WHISPER_MODEL", "base.en"), device="cpu", compute_type="int8")
        segs, _ = _whisper.transcribe(resample(wav, SR, 16000), language="en", word_timestamps=True, vad_filter=False)
        return [(w.word.strip(), w.start, w.end) for s in segs for w in (s.words or [])]
    except Exception as e:
        log(f"whisper unavailable ({e}); using proportional timings")
        return None


def norm(w):
    return re.sub(r"[^a-z0-9]", "", w.lower())


def subtokens(words):
    """Split words on punctuation/hyphens so 'over-engineering' matches 'over -engineering'."""
    out = []
    for i, w in enumerate(words):
        for t in re.split(r"[^a-z0-9]+", w.lower()):
            if t:
                out.append((t, i))
    return out


def strip_unscripted(wav, script_words, min_extra=6):
    """Cut speech before the first / after the last scripted word (e.g. a style instruction read aloud)."""
    heard = whisper_words(wav)
    if not heard:
        return wav, 0
    from difflib import SequenceMatcher
    a = subtokens(script_words)
    b = subtokens([w for w, _, _ in heard])
    blocks = [m for m in SequenceMatcher(None, [t for t, _ in a], [t for t, _ in b], autojunk=False).get_matching_blocks() if m.size >= 3]
    if not blocks:
        return wav, 0
    first, last = blocks[0], blocks[-1]
    lead_words = b[first.b][1]                      # heard words before the script starts
    end_word = b[last.b + last.size - 1][1]
    trail_words = len(heard) - 1 - end_word
    cut_start = heard[lead_words][1] - 0.12 if lead_words >= min_extra and first.a <= 2 else 0.0
    cut_end = heard[end_word][2] + 0.25 if trail_words >= min_extra and last.a + last.size >= len(a) - 2 else None
    if cut_start <= 0 and cut_end is None:
        return wav, 0
    s = int(max(0.0, cut_start) * SR)
    e = int(cut_end * SR) if cut_end else len(wav)
    removed = (lead_words if cut_start > 0 else 0) + (trail_words if cut_end else 0)
    log(f"   removed {removed} unscripted word(s): '{' '.join(w for w, _, _ in heard[:lead_words])[:80]}'")
    return wav[s:e], removed


def align(script_words, heard, duration):
    """Map each script word to a time span using whisper's words; interpolate the gaps."""
    n = len(script_words)
    times = [None] * n
    if heard:
        from difflib import SequenceMatcher
        a = [norm(w) for w in script_words]
        b = [norm(w) for w, _, _ in heard]
        for tag, i1, i2, j1, j2 in SequenceMatcher(None, a, b, autojunk=False).get_opcodes():
            if tag == "equal":
                for k in range(i2 - i1):
                    times[i1 + k] = (heard[j1 + k][1], heard[j1 + k][2])
            elif tag == "replace" and i2 - i1 > 0 and j2 - j1 > 0:
                s, e = heard[j1][1], heard[j2 - 1][2]
                for k in range(i2 - i1):
                    times[i1 + k] = (s + (e - s) * k / (i2 - i1), s + (e - s) * (k + 1) / (i2 - i1))
    # Fill unknown spans proportionally to word length between known neighbours.
    known = [i for i, t in enumerate(times) if t]
    if not known:
        total = sum(len(w) + 1 for w in script_words)
        t, out = LEAD_IN, []
        span = max(0.1, duration - LEAD_IN - TAIL)
        for w in script_words:
            d = span * (len(w) + 1) / total
            out.append((t, t + d))
            t += d
        return out
    i = 0
    while i < n:
        if times[i]:
            i += 1
            continue
        j = i
        while j < n and not times[j]:
            j += 1
        start = times[i - 1][1] if i > 0 else LEAD_IN
        end = times[j][0] if j < n else max(start + 0.3 * (j - i), duration - TAIL)
        total = sum(len(script_words[k]) + 1 for k in range(i, j))
        t = start
        for k in range(i, j):
            d = (end - start) * (len(script_words[k]) + 1) / total
            times[k] = (t, t + d)
            t += d
        i = j
    return times


def envelope(wav, fps=30):
    hop = SR // fps
    n = len(wav) // hop + 1
    rms = np.array([float(np.sqrt(np.mean(np.square(wav[i * hop:(i + 1) * hop])))) if i * hop < len(wav) else 0.0 for i in range(n)])
    ref = float(np.percentile(rms[rms > 0.005], 95)) if np.any(rms > 0.005) else 1.0
    out, prev = [], 0.0
    for v in np.clip(rms / (ref or 1.0), 0, 1):
        prev = v if v > prev else prev * 0.75 + v * 0.25
        out.append(round(float(prev), 3))
    return out


def trim_silence(wav, thresh=0.01):
    idx = np.where(np.abs(wav) > thresh)[0]
    if len(idx) == 0:
        return wav
    return wav[max(0, idx[0] - int(0.05 * SR)): min(len(wav), idx[-1] + int(0.1 * SR))]


GROUP_WORDS = int(os.environ.get("TTS_GROUP_WORDS", "170"))


def matched_words(script_words, heard):
    """Indices of script words whisper heard exactly (not interpolated)."""
    from difflib import SequenceMatcher
    a = [norm(w) for w in script_words]
    b = [norm(w) for w, _, _ in heard]
    out = set()
    for tag, i1, i2, j1, j2 in SequenceMatcher(None, a, b, autojunk=False).get_opcodes():
        if tag == "equal":
            out.update(range(i1, i2))
    return out


def split_group(wav, items):
    """Cut one recording of several scenes back into the scenes, in the pause between them.
    None when a boundary is not certain (a boundary word not heard, or no pause): then each scene is voiced alone."""
    heard = whisper_words(wav)
    if not heard:
        return None
    words = [w for it in items for w in it["text"].split()]
    times = align(words, heard, len(wav) / SR)
    sure = matched_words(words, heard)
    cuts, k = [], 0
    for it in items[:-1]:
        k += len(it["text"].split())
        if (k - 1) not in sure or k not in sure:
            log(f"   group split: boundary after {it['id']} not heard clearly")
            return None
        end_prev, start_next = times[k - 1][1], times[k][0]
        if start_next - end_prev < 0.12:
            log(f"   group split: no pause after {it['id']} ({start_next - end_prev:.2f}s)")
            return None
        cuts.append((end_prev + start_next) / 2)
    bounds = [0] + [int(c * SR) for c in cuts] + [len(wav)]
    return [wav[bounds[i]:bounds[i + 1]] for i in range(len(items))]


def groups_of(items, limit):
    out, cur, n = [], [], 0
    for it in items:
        w = len(it["text"].split())
        if cur and n + w > limit:
            out.append(cur)
            cur, n = [], 0
        cur.append(it)
        n += w
    if cur:
        out.append(cur)
    return out


def main():
    # Libraries (e.g. resemble-perth) print to stdout; keep stdout clean for the JSON result.
    result_out, sys.stdout = sys.stdout, sys.stderr
    job = json.load(open(sys.argv[1], encoding="utf8"))
    cfg = job.get("voice", {})
    order = job.get("engines", ["gemini", "chatterbox", "kokoro"])
    loaded, failed = {}, set()

    def engine(name):
        if name not in loaded:
            loaded[name] = ENGINES[name](cfg)
        return loaded[name]

    def synth_with(item, names):
        for name in names:
            if name in failed:
                continue
            try:
                t = time.time()
                wav = engine(name).synth(item["text"])
                log(f"tts {item['id']}: {name} {len(wav) / SR:.1f}s audio in {time.time() - t:.0f}s")
                return wav, name
            except Exception as e:
                log(f"tts {item['id']}: {name} failed: {e}")
                failed.add(name)  # don't retry a broken engine (e.g. quota gone) for every item
        raise SystemExit(f"all TTS engines failed for {item['id']}")

    def key(name):
        # A voice is the engine and, for Gemini, the model (models deliver the same voice differently).
        return f"gemini:{getattr(loaded.get('gemini'), 'last_model', '')}" if name == "gemini" else name

    raw = {}
    # Free tier: several consecutive scenes in one Gemini request (far fewer requests against the daily
    # quota), cut back into scenes at the pauses whisper hears between them.
    if order and order[0] == "gemini" and GROUP_WORDS > 0:
        for g in groups_of(job["items"], GROUP_WORDS):
            if len(g) < 2 or "gemini" in failed:
                continue
            try:
                t = time.time()
                wav = engine("gemini").synth("\n\n".join(it["text"] for it in g))
                parts = split_group(wav, g)
                ids = "+".join(it["id"] for it in g)
                if not parts:
                    log(f"tts {ids}: one request ({len(wav) / SR:.1f}s) could not be split safely; voicing these scenes one by one")
                    continue
                for it, p in zip(g, parts):
                    raw[it["id"]] = (p, "gemini", key("gemini"))
                log(f"tts {ids}: gemini {len(wav) / SR:.1f}s audio in one request ({time.time() - t:.0f}s), split at the scene pauses")
            except Exception as e:
                if "Gemini call blocked" in str(e):
                    raise
                log(f"tts group: gemini failed ({e}); voicing scene by scene")
    for item in job["items"]:
        if item["id"] not in raw:
            wav, name = synth_with(item, order)
            raw[item["id"]] = (wav, name, key(name))

    # One voice per video: if an engine or a Gemini model dropped out midway (e.g. its daily quota),
    # re-voice the other items with the voice that is still working.
    used = {k for _, _, k in raw.values()}
    if len(used) > 1:
        last = raw[job["items"][-1]["id"]]
        final_name, final_key = last[1], last[2]
        log(f"mixed voices ({', '.join(sorted(used))}) — re-voicing everything with {final_key}")
        for item in job["items"]:
            if raw[item["id"]][2] != final_key:
                wav, name = synth_with(item, [final_name])
                raw[item["id"]] = (wav, name, key(name))
        still = {k for _, _, k in raw.values()}
        if len(still) > 1:
            raise SystemExit(f"could not voice the video with one voice ({', '.join(sorted(still))})")

    results = []
    for item in job["items"]:
        wav, used_name, used_key = raw[item["id"]]
        wav, _ = strip_unscripted(trim_silence(wav), item["text"].split())
        wav = trim_silence(wav)
        peak = float(np.max(np.abs(wav))) or 1.0
        wav = np.concatenate([np.zeros(int(SR * LEAD_IN), np.float32), wav * (0.89 / peak), np.zeros(int(SR * TAIL), np.float32)])
        os.makedirs(os.path.dirname(item["out"]), exist_ok=True)
        sf.write(item["out"], wav, SR)
        duration = len(wav) / SR
        words = item["text"].split()
        times = align(words, whisper_words(wav), duration)
        results.append({
            "id": item["id"], "out": item["out"], "duration": round(duration, 3), "engine": used_name, "voice": used_key,
            "words": [{"w": w, "start": round(s, 3), "end": round(e, 3)} for w, (s, e) in zip(words, times)],
            "levels": envelope(wav),
        })
    result_out.write("\n" + json.dumps({"items": results}) + "\n")
    result_out.flush()


if __name__ == "__main__":
    main()
