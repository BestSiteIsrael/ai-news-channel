"""Checks for the narration helpers (run by test/narrate.test.ts)."""
import io
import os
import sys

import numpy as np
import soundfile as sf

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src", "tts"))
import narrate as n  # noqa: E402

SR = n.SR

# every helper main() relies on exists
for f in ["align", "strip_unscripted", "subtokens", "envelope", "whisper_words", "decode_audio", "trim_silence", "main"]:
    assert hasattr(n, f), f"missing {f}"

# alignment fills gaps between heard words
t = n.align("one two three four".split(), [("one", 0.1, 0.3), ("two", 0.4, 0.6), ("four", 1.0, 1.2)], 2.0)
assert t[2] == (0.6, 1.0), t

# audio decoding: wav container and raw PCM
x = (np.sin(np.linspace(0, 600, 48000)) * 0.5).astype(np.float32)
b = io.BytesIO(); sf.write(b, x, 48000, format="WAV")
assert len(n.decode_audio(b.getvalue(), "audio/wav")) == 24000
assert len(n.decode_audio((x * 32767).astype("<i2").tobytes(), "audio/L16;rate=24000")) == 48000

# guard removes a read-aloud instruction but keeps real script words
def run(script, heard_text):
    heard = [(w, i * 0.4, i * 0.4 + 0.3) for i, w in enumerate(heard_text.split())]
    n.whisper_words = lambda wav: heard
    return n.strip_unscripted(np.ones(int(SR * 20), dtype=np.float32), script.split())[1]

assert run("Stop over-engineering your agent memory today.", "Stop over -engineering your agent memory today.") == 0
assert run("Here is how you set up the tool in two minutes", "Say in a warm friendly energetic voice like a tech YouTuber Here is how you set up the tool in two minutes") == 11
print("narrate ok")

# one voice per video: an engine that dies midway triggers re-voicing with the fallback
import json, tempfile
calls = []
class Good:
    def __init__(self, cfg): pass
    def synth(self, text):
        calls.append(("good", text)); return np.ones(SR, dtype=np.float32) * 0.5
class Flaky:
    n = 0
    def __init__(self, cfg): pass
    def synth(self, text):
        Flaky.n += 1
        if Flaky.n > 1: raise RuntimeError("quota")
        calls.append(("flaky", text)); return np.ones(SR, dtype=np.float32) * 0.5
n.ENGINES = {"flaky": Flaky, "good": Good}
n.whisper_words = lambda wav: None
tmp = tempfile.mkdtemp()
job = {"engines": ["flaky", "good"], "items": [{"id": f"s{i}", "text": f"Line number {i} here.", "out": f"{tmp}/s{i}.wav"} for i in range(3)]}
open(f"{tmp}/job.json", "w").write(json.dumps(job))
sys.argv = ["narrate", f"{tmp}/job.json"]
out = io.StringIO(); old = sys.stdout; sys.stdout = out
n.main(); sys.stdout = old
engines = [i["engine"] for i in json.loads(out.getvalue())["items"]]
assert engines == ["good", "good", "good"], engines
print("voice consistency ok")
