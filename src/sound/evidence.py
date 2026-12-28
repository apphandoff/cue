"""Cue's local acoustic worker. Input media stays in a temporary private window.
No log or stdout output may contain words or audio. Only result.json carries evidence.
"""
from __future__ import annotations

import hashlib
import importlib.metadata
import json
import os
from pathlib import Path
import re
import sys
import unicodedata

HZ = 48_000
ANALYSIS_HZ = 16_000
WHISPER = ("Systran/faster-whisper-small", "536b0662742c02347bc0e980a01041f333bce120",
           ["config.json", "tokenizer.json", "vocabulary.txt", "model.bin"])
CTC = ("Xenova/wav2vec2-base-960h", "a19f851b3d42865797e410752b4c570c871e4825",
       ["config.json", "preprocessor_config.json", "vocab.json", "onnx/model.onnx"])
THREADS = max(1, min(4, (os.cpu_count() or 2) // 2))


class EvidenceError(Exception):
    def __init__(self, code: str, message: str, repair: str):
        self.diagnostic = dict(code=code, message=message, repair=repair)


def model_directory(which, *, download=False):
    from huggingface_hub import snapshot_download
    repo, sha, files = which
    try:
        path = Path(snapshot_download(repo, revision=sha, allow_patterns=files,
                                      local_files_only=not download, max_workers=2))
        if all((path / file).is_file() for file in files):
            return path
    except Exception:
        if download:
            raise
    raise EvidenceError("provider_unavailable", "Missing pinned model " + repo + "@" + sha + ".",
                        "Install the local weights using src/sound/evidence.py --install or register timed tokens.")


def model_info(which):
    return dict(model=which[0], revision=which[1])


def silero(audio):
    from faster_whisper.vad import get_speech_timestamps
    options = dict(threshold=0.5, min_speech_duration_ms=80, min_silence_duration_ms=96, speech_pad_ms=0)
    observed = get_speech_timestamps(audio, sampling_rate=ANALYSIS_HZ, **options)
    return [(w["start"], w["end"]) for w in observed], {
        **options, "model": "Silero VAD", "faster_whisper": importlib.metadata.version("faster-whisper"),
    }


def acoustic_onsets(samples, offset, start, end):
    """Hann spectral flux on each input channel, refined to a sample-local attack."""
    from scipy.ndimage import median_filter
    width, hop, minimum = 1024, 240, 2400
    window = np.hanning(width)
    candidates = []
    for channel in range(samples.shape[1]):
        x = samples[:, channel]
        if x.size < width + 2 * hop:
            continue
        frames = np.lib.stride_tricks.sliding_window_view(x, width)[::hop]
        flux = np.zeros(len(frames))
        # Include one predecessor between batches. Never fabricate that predecessor
        # by comparing the first available window to digital silence.
        for i in range(1, len(frames), 512):
            part = frames[i - 1:i + 512]
            mag = np.log1p(np.abs(np.fft.rfft(part * window, axis=1)))
            flux[i:i + len(part) - 1] = np.maximum(0, np.diff(mag, axis=0)).sum(axis=1)
        # True MAD about each local median over 400 ms, with clipped end support.
        pad = 40
        med = median_filter(flux, size=2 * pad + 1, mode="nearest")
        peaks = np.flatnonzero((flux[1:-1] > flux[:-2]) & (flux[1:-1] >= flux[2:])) + 1
        for k in peaks:
            local = flux[max(1, k-pad):k+pad+1]
            middle = np.median(local) if k <= pad or k + pad >= len(flux) else med[k]
            mad = np.median(np.abs(local - middle))
            if flux[k] <= middle + 3 * max(1e-9, mad):
                continue
            # A delta's maximum positive flux precedes its exact sample.
            # Refine inside the increasing lobe using the first largest step.
            a = k * hop + width // 2
            b = min(len(x), (k + 1) * hop + width)
            slope = np.abs(np.diff(x[a-1:b]))
            sample = int(offset + a + np.argmax(slope))
            if start <= sample < end:
                candidates.append(dict(sample=sample, strength=float(flux[k]), channel=channel))
    # Suppress duplicates across channels and within each 50 ms neighborhood.
    selected, grid = [], {}
    for event in sorted(candidates, key=lambda z: (-z["strength"], z["sample"], z["channel"])):
        k = event["sample"] // minimum
        if any(abs(grid[q] - event["sample"]) < minimum for q in (k-1, k, k+1) if q in grid):
            continue
        selected.append(event)
        grid[k] = event["sample"]
    return sorted(selected, key=lambda z: z["sample"])


def local_whisper(audio, language, offset):
    from faster_whisper import WhisperModel
    model = WhisperModel(str(model_directory(WHISPER)), device="cpu", compute_type="int8",
                         cpu_threads=THREADS, local_files_only=True)
    segments, info = model.transcribe(audio, language=language, word_timestamps=True,
                                      beam_size=5, condition_on_previous_text=False,
                                      vad_filter=False, temperature=0.0)
    tokens, raw = [], []
    for segment in segments:
        raw.append(dict(id=segment.id, start=segment.start, end=segment.end,
                        text=segment.text, avg_logprob=segment.avg_logprob,
                        no_speech_prob=segment.no_speech_prob,
                        words=[vars(w) for w in segment.words or []]))
        for w in segment.words or []:
            if w.word.strip():
                tokens.append(dict(original=w.word.strip(),
                                   startSample=offset + round(HZ * w.start),
                                   endSample=offset + round(HZ * w.end),
                                   score=float(w.probability)))
    return tokens, {**model_info(WHISPER), "segments":raw, "language":info.language,
                    "languageProbability":info.language_probability,
                    "scoreKind": "Whisper word probability", "compute":"int8", "offset":offset}


def voiced_peaks(tokens, voices, samples, base):
    """25 ms RMS on a source-anchored 5 ms grid, with earliest ties."""
    width, hop = 1200, 240
    mono = np.mean(samples, axis=1, dtype=np.float64)
    power = np.cumsum(np.concatenate(([0.0], np.square(mono))))
    for token in tokens:
        best = -1.0
        for v0, v1 in voices:
            lo, hi = max(token["startSample"], v0), min(token["endSample"], v1)
            if hi <= lo:
                continue
            first = max(lo, v0 + width // 2, base + width // 2)
            last = min(hi, v1 - width // 2 + 1, base + len(mono) - width // 2 + 1)
            centers = np.arange((first + hop - 1) // hop * hop, last, hop, dtype=np.int64)
            if centers.size == 0:
                continue
            at = centers - base - width // 2
            windows = (power[at + width] - power[at]) / width
            idx = np.argmax(windows)
            if windows[idx] > best:
                best = windows[idx]
                token["peakSample"] = int(centers[idx])


def ctc_text(text):
    norm = unicodedata.normalize("NFKC", text).replace("’", "'").upper()
    return "".join(c for c in norm if c.isalnum() or c == "'").strip("'")


def ctc_logits(audio, path):
    """Overlapped inference. The conv stack uses 400 samples with a stride of 320."""
    import onnxruntime as ort
    from scipy.special import log_softmax
    options = ort.SessionOptions()
    options.intra_op_num_threads = THREADS
    options.inter_op_num_threads = 1
    model = ort.InferenceSession(str(path / "onnx" / "model.onnx"), options, providers=["CPUExecutionProvider"])
    stride, support, guard, block = 320, 400, 75, 900
    outputs = []
    frames = max(0, 1 + (len(audio) - support) // stride)
    if frames == 0:
        return np.empty((0, 32))
    for i in range(0, frames, block):
        lo, hi = max(0, i - guard), min(frames, i + block + guard)
        x = audio[lo*stride: (hi-1)*stride + support]
        x = (x - x.mean()) / np.sqrt(x.var() + 1e-7)
        logits = model.run(["logits"], {"input_values": x[None].astype(np.float32)})[0][0]
        outputs.append(logits[i-lo:min(i+block, frames)-lo])
    return log_softmax(np.concatenate(outputs), axis=1)


def ctc_path(logp, symbols):
    """Viterbi over alternating blanks and labels including repeated characters.
    Prefix/suffix may be outside the supplied copy. Only the best global route
    through all supplied labels is admissible. Low-probability labels stay visible.
    """
    states = 2 * len(symbols) + 1
    if len(logp) == 0 or len(symbols) == 0 or len(symbols) > len(logp):
        return None
    if len(logp) * states > 40_000_000:
        raise EvidenceError("alignment_range", "Too many CTC states for one alignment.",
                            "Split the supplied text and time range into shorter speech requests.")
    labels = np.zeros(states, dtype=np.int32)
    labels[1::2] = symbols
    allow_skip = np.zeros(states, dtype=bool)
    allow_skip[2:] = (labels[2:] != 0) & (labels[2:] != labels[:-2])
    score = np.full(states, -np.inf)
    score[0] = 0
    back = np.zeros((len(logp), states), dtype=np.uint8)
    final = -np.inf
    end = None
    options = np.full((3, states), -np.inf)
    index = np.arange(states)
    for t, frame in enumerate(logp):
        options[0] = score
        options[1,1:] = score[:-1]
        options[2,2:] = score[:-2]
        options[2,~allow_skip] = -np.inf
        best = options.argmax(axis=0)
        score = options[best, index] + frame[labels] - frame.max()
        back[t] = best
        # Any preceding content is allowed before the actual transcript.
        score[0] = 0.0
        if score[-2] > final:
            final, end = score[-2], t
    if end is None:
        return None
    state, result = states - 2, [[] for _ in symbols]
    for t in range(end, -1, -1):
        if state % 2:
            result[state//2].append((t, float(logp[t, labels[state]])))
        state -= int(back[t, state])
        if state == 0:
            break
    return result if all(result) else None


def ctc_align(copy, audio, offset):
    path = model_directory(CTC)
    vocab = json.loads((path / "vocab.json").read_text(encoding="utf-8"))
    pieces = [(word, ctc_text(word)) for word in copy]
    symbols, groups, unresolved = [], [], []
    for word_index, (original, norm) in enumerate(pieces):
        if not norm or any(c not in vocab for c in norm):
            unresolved.append(original)
            continue
        if symbols:
            symbols.append(vocab["|"])
        start = len(symbols)
        symbols.extend(vocab[c] for c in norm)
        groups.append((original, start, len(symbols), word_index))
    logp = ctc_logits(audio, path)
    route = ctc_path(logp, symbols)
    if route is None:
        return [], copy, []
    words, reviews = [], []
    for original, start, end, word_index in groups:
        spans = [item for cluster in route[start:end] for item in cluster]
        lo, hi = min(t for t, _ in spans), max(t for t, _ in spans)
        score = float(np.exp(np.mean([p for _, p in spans])))
        # Each output label is centered on a 400-sample receptive field.
        word = dict(original=original, wordIndex=word_index, startSample=offset + 3 * (lo * 320 + 40),
                    endSample=offset + 3 * (hi * 320 + 360), score=score)
        if score < 0.6:
            unresolved.append(original)
            reviews.append(word)
        else:
            words.append(word)
    return words, unresolved, reviews


def requested_words(r, audio, offset, voices):
    if r.get("timed") is not None:
        return r["timed"], [], "timed-transcript", dict(supplied=True)
    if not voices:
        return [], [], "silero", {}
    language = r.get("language")
    copy = r.get("transcript")
    if copy is not None:
        words = copy.split()
        if language and not language.lower().startswith("en"):
            return [], words, "ctc-unsupported", dict(language=language)
        tokens, unresolved, review = ctc_align(words, audio, offset)
        return tokens, unresolved, "wav2vec2-ctc", {
            **model_info(CTC), "scoreKind":"CTC geometric mean", "review":review, "offset":offset,
        }
    remote = r.get("remote")
    if remote is not None:
        raw, info = remote["tokens"], remote["metadata"]
        provider, unresolved = "groq-whisper-large-v3", remote["unresolved"]
    else:
        raw, info = local_whisper(audio, language, offset)
        provider, unresolved = "faster-whisper-small", []
    valid = []
    for word in raw:
        if word["endSample"] <= word["startSample"]:
            unresolved.append(word["original"])
            continue
        # A token in a wholly silent window is not observed speech. Keep raw
        # hypotheses in the provider receipt, never use them for anchor binding.
        if not any(word["startSample"] < b and word["endSample"] > a for a, b in voices):
            unresolved.append(word["original"])
            continue
        valid.append(word)
    # Word timestamps can absorb a pause, borrow the previous syllable, or
    # move the first word to sample zero. Run an independent phonetic alignment
    # and keep both sets of observations. A weak CTC path does not disprove a
    # supported provider span. It may never repair a contradicted one.
    aligned = {}
    if info.get("language") == "en":
        words, _, review = ctc_align([t["original"] for t in valid], audio, offset)
        aligned = {t["wordIndex"]:t for t in words}
        info["ctc"] = {**model_info(CTC), "review":review,
                       "scoreKind":"CTC geometric mean", "accepted":[]}
    resolved = []
    for i, old in enumerate(valid):
        lo, hi = old["startSample"], old["endSample"]
        support = sum(max(0, min(hi,b)-max(lo,a)) for a,b in voices)
        new = aligned.get(i)
        if (new and old["original"] == new["original"]
                and lo < new["endSample"] and hi > new["startSample"]
                and any(new["startSample"] < b and new["endSample"] > a for a,b in voices)):
            info["ctc"]["accepted"].append(new)
            word = {**new, "provider":"wav2vec2-ctc"}
        elif hi - lo - support > HZ * .14 or support < (hi - lo) * .5:
            unresolved.append(old["original"])
            continue
        else:
            word = dict(old)

        # When one side has poor phonetic support, the accepted CTC boundary
        # bounds the adjacent Whisper interval. Never change the supported side
        # or invent duration for an interval swallowed by a stronger observation.
        if resolved and resolved[-1]["endSample"] > word["startSample"]:
            prev = resolved[-1]
            if word.get("provider") == "wav2vec2-ctc":
                if word["startSample"] <= prev["startSample"]:
                    unresolved.append(resolved.pop()["original"])
                else:
                    prev["endSample"] = word["startSample"]
            else:
                if prev["endSample"] >= word["endSample"]:
                    unresolved.append(word["original"])
                    continue
                word["startSample"] = prev["endSample"]
        resolved.append(word)
    return resolved, unresolved, provider, info


def execute(r):
    samples = np.memmap(r["pcm"], dtype="<f4", mode="r").reshape((-1, r["channels"]))
    base = r["base"]
    start, end = r["start"], r["end"]
    a, b = max(0, start - base), min(len(samples), end - base)
    observed = samples[a:b]
    if b <= a:
        raise EvidenceError("audio_empty", "No audio samples overlap this source interval.",
                            "Select an interval within the actual audio stream.")
    peak = float(np.abs(observed).max())
    if not np.isfinite(peak):
        raise EvidenceError("audio_corrupt", "Decoded audio contains non-finite samples.",
                            "Inspect the source stream or provide a verified replacement.")
    result = dict(tokens=[], voice=[], transients=[], unresolved=[], provider="waveform",
                  metadata={"peak":peak, "base":base, "samples":len(samples)})
    if peak == 0:
        result["state"] = "silent"
        return result
    if r["kind"] == "transient":
        events = acoustic_onsets(samples, base, start, end)
        result.update(transients=events, provider="spectral-flux", state="ready" if events else "unvoiced")
        result["metadata"].update(hop=240, width=1024, medianMs=400, suppressionMs=50)
        return result

    from scipy.signal import resample_poly
    mono = np.mean(samples, axis=1)
    audio = resample_poly(mono, 1, 3).astype(np.float32)
    vad, vad_info = silero(audio)
    voices = [(base + 3 * i, min(base + 3 * j, base + len(samples))) for i,j in vad]
    result["voice"] = [[max(a, start), min(b, end)] for a,b in voices if b > start and a < end]
    result["metadata"].update(vad=vad_info, analysisHz=ANALYSIS_HZ)
    result.update(provider="silero", state="ready" if result["voice"] else "unvoiced")
    if r["kind"] == "speech":
        tokens, unresolved, provider, info = requested_words(r, audio, base, voices)
        kept = [w for w in tokens if w["endSample"] > start and w["startSample"] < end]
        voiced_peaks(kept, voices, samples, base)
        result.update(tokens=kept, provider=provider, unresolved=unresolved)
        result["metadata"]["speech"] = info
        if unresolved or result["voice"] and not kept:
            result["state"] = "partial"
    return result


if __name__ == "__main__":
    if sys.argv[1] == "--install":
        for spec in (WHISPER, CTC):
            model_directory(spec, download=True)
            print(spec[0], spec[1])
        sys.exit()
    request = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    try:
        import numpy as np
        response = execute(request)
    except EvidenceError as e:
        response = dict(error=e.diagnostic)
    except ImportError as e:
        response = dict(error=dict(code="provider_unavailable",
                                   message="Missing Python package " + str(e.name) + ".",
                                   repair="Install the speech worker dependencies for this interpreter."))
    Path(request["out"]).write_text(json.dumps(response, ensure_ascii=False, allow_nan=False),
                                    encoding="utf-8")
