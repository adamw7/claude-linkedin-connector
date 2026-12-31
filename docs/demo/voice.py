"""Speaks narration.json with the Kokoro text-to-speech model (Apache-2.0), one WAV per line, and notes how long each is.

Usage: python voice.py <kokoro .onnx> <folder with Kokoro's voices, *.bin> <output folder> [voice]
Needs: pip install kokoro-onnx soundfile pocketsphinx (kokoro-onnx for its phonemizer and vocabulary, pocketsphinx to
find when each word is said)
"""
import json
import re
import sys
from pathlib import Path

import numpy as np
import onnxruntime
import soundfile
from kokoro_onnx.tokenizer import Tokenizer
from pocketsphinx import Decoder

RATE = 24_000
SPEED = 0.95

model, voices, out = map(Path, sys.argv[1:4])
voice = sys.argv[4] if len(sys.argv) > 4 else "af_heart"
styles = np.fromfile(voices / f"{voice}.bin", dtype=np.float32).reshape(-1, 1, 256)
session = onnxruntime.InferenceSession(str(model), providers=["CPUExecutionProvider"])
# What the model calls the phonemes, which differs between its ONNX versions.
TOKENS = session.get_inputs()[0].name
tokenizer = Tokenizer()
out.mkdir(parents=True, exist_ok=True)


# eSpeak's American English in the symbols Kokoro was trained on (as its own phonemizer, misaki, maps them), in order.
SYMBOLS = [
    ("aɪ", "I"), ("aʊ", "W"), ("eɪ", "A"), ("oʊ", "O"), ("ɔɪ", "Y"), ("dʒ", "ʤ"), ("tʃ", "ʧ"), ("əl", "ᵊl"),
    ("ɚɹ", "əɹ"), ("ɚ", "əɹ"), ("ɜːɹ", "ɜɹ"), ("ɜː", "ɜɹ"), ("ɐ", "ə"), ("ɾ", "T"), ("ː", ""),
]
# Names eSpeak splits in two.
NAMES = [("lˈɪŋkt ɪn", "lˈɪŋktˌɪn"), ("lˈɪŋkt ˈɪn", "lˈɪŋktˌɪn"), ("ɡˈɪt hˈʌb", "ɡˈɪthˌʌb")]


def speak(text: str) -> tuple[str, np.ndarray]:
    phonemes = tokenizer.phonemize(text, "en-us")
    for espeak, kokoro in NAMES + SYMBOLS:
        phonemes = phonemes.replace(espeak, kokoro)
    tokens = tokenizer.tokenize(phonemes)
    inputs = {
        TOKENS: np.array([[0, *tokens, 0]], dtype=np.int64),
        "style": styles[len(tokens)],
        "speed": np.array([SPEED], dtype=np.float32),
    }
    return phonemes, session.run(None, inputs)[0].squeeze()


def trim(audio: np.ndarray) -> np.ndarray:
    """Cuts the silence around the speech, so pauses are only where the video puts them."""
    loud = np.flatnonzero(np.abs(audio) > 0.01)
    pad = int(0.04 * RATE)
    return audio[max(loud[0] - pad, 0) : loud[-1] + 3 * pad]


def word_times(text: str, audio: np.ndarray) -> list[dict]:
    """When each word starts and ends, in seconds."""
    resampled = np.interp(np.arange(0, len(audio), RATE / 16_000), np.arange(len(audio)), audio)
    pcm = (np.clip(resampled, -1, 1) * 32767).astype("<i2").tobytes()
    decoder = Decoder(samprate=16_000, loglevel="FATAL")
    for word, sounds in [("claude", "K L AO D"), ("linkedin", "L IH NG K T IH N"), ("github", "G IH T HH AH B"), ("carousels", "K EH R AH S EH L Z")]:
        if decoder.lookup_word(word) is None:
            decoder.add_word(word, sounds, True)
    words = re.findall(r"[\w']+", text)
    decoder.set_align_text(" ".join(words).lower())
    decoder.start_utt()
    decoder.process_raw(pcm, full_utt=True)
    decoder.end_utt()
    spoken = [s for s in decoder.seg() if not s.word.startswith(("<", "["))]
    assert len(spoken) == len(words), f"{len(spoken)} of {len(words)} words found in: {text}"
    return [{"word": w, "start": s.start_frame / 100, "end": (s.end_frame + 1) / 100} for w, s in zip(words, spoken)]


voiced = {}
for line in json.loads((Path(__file__).parent / "narration.json").read_text("utf8")):
    phonemes, audio = speak(line["text"])
    audio = trim(audio)
    soundfile.write(out / f"{line['id']}.wav", audio, RATE)
    length = round(len(audio) / RATE, 3)
    voiced[line["id"]] = {"seconds": length, "text": line["text"], "words": word_times(line["text"], audio)}
    print(f"{length:6.2f}s {line['id']}: {phonemes}")
(out / "voice.json").write_text(json.dumps(voiced, indent=1, ensure_ascii=False), "utf8")
print(f"{sum(line['seconds'] for line in voiced.values()):6.2f}s in all")
