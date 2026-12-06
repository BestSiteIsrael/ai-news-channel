"""Render the same tutorial-style line with several voice engines so they can be compared by ear."""
import base64, json, os, sys, time, urllib.request, wave

TEXT = ("Want to turn a fifty-page PDF into a two-minute brief you can actually use? "
        "Here's the trick. Open the tool, drop in your file, and instead of asking for a summary, "
        "ask for the three decisions you need to make. Let me show you exactly how it works.")
OUT = "voice-samples"
os.makedirs(OUT, exist_ok=True)
report = []

def save_pcm(path, pcm, rate=24000):
    with wave.open(path, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(rate); w.writeframes(pcm)

# 1) Kokoro (current)
try:
    from kokoro_onnx import Kokoro
    import soundfile as sf
    k = Kokoro("models/kokoro-v1.0.onnx", "models/voices-v1.0.bin")
    for v in ["af_heart", "am_michael"]:
        t = time.time(); s, sr = k.create(TEXT, voice=v, speed=1.0, lang="en-us")
        sf.write(f"{OUT}/1-kokoro-{v}.wav", s, sr); report.append(f"kokoro {v}: {time.time()-t:.1f}s")
except Exception as e:
    report.append(f"kokoro failed: {e}")

# 2) Gemini TTS (uses the same free Gemini key)
key = os.environ.get("GEMINI_API_KEY", "")
if key:
    try:
        models = json.load(urllib.request.urlopen(f"https://generativelanguage.googleapis.com/v1beta/models?key={key}&pageSize=200"))["models"]
        tts = [m["name"].split("/")[-1] for m in models if "tts" in m["name"] and "generateContent" in m.get("supportedGenerationMethods", [])]
        report.append("gemini tts models: " + ", ".join(tts))
        tts.sort(key=lambda n: ("lite" in n, "pro" in n, n), reverse=False)
        model = next((m for m in tts if "flash" in m and "lite" not in m), tts[0] if tts else None)
        for voice in ["Kore", "Charon", "Puck"]:
            body = {
                "contents": [{"parts": [{"text": "Read this like a friendly, energetic tech YouTuber explaining something useful to a friend — natural pace, warm, clearly excited but not over the top:\n\n" + TEXT}]}],
                "generationConfig": {"responseModalities": ["AUDIO"], "speechConfig": {"voiceConfig": {"prebuiltVoiceConfig": {"voiceName": voice}}}},
            }
            req = urllib.request.Request(f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent?key={key}",
                                         data=json.dumps(body).encode(), headers={"content-type": "application/json"})
            t = time.time(); res = json.load(urllib.request.urlopen(req, timeout=180))
            part = res["candidates"][0]["content"]["parts"][0]["inlineData"]
            save_pcm(f"{OUT}/2-gemini-{voice}.wav", base64.b64decode(part["data"]))
            report.append(f"gemini {model} {voice}: {time.time()-t:.1f}s ({part.get('mimeType')})")
            time.sleep(8)
    except Exception as e:
        report.append(f"gemini failed: {getattr(e, 'read', lambda: b'')().decode()[:400] or e}")

# 3) Chatterbox (open source, MIT, CPU)
try:
    import torchaudio
    from chatterbox.tts import ChatterboxTTS
    m = ChatterboxTTS.from_pretrained(device="cpu")
    for ex in [0.5, 0.7]:
        t = time.time(); w = m.generate(TEXT, exaggeration=ex, cfg_weight=0.5)
        torchaudio.save(f"{OUT}/3-chatterbox-exag{ex}.wav", w, m.sr); report.append(f"chatterbox exaggeration {ex}: {time.time()-t:.1f}s on CPU")
except Exception as e:
    report.append(f"chatterbox failed: {e}")

open(f"{OUT}/report.txt", "w").write("\n".join(report) + "\n")
print("\n".join(report))
