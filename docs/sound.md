# Cue sound and speech

A recording has one clock. The speaker’s word, the PCM sent to the mixer and the decoded MP4 must agree on when a source event occurred. A trim, split or speed change alters its mapping to the film. The source measurements remain pinned.

## Installation

Authored edits, mixing and export need Node and FFmpeg with ffprobe on PATH. Delivery was exercised with FFmpeg 9.0.1 including libx264, AAC, the setts bitstream filter with prescale, astats, axcorrelate, asdr and ebur128. Speech, activity and transient preparation additionally use a local Python worker. No model is loaded during import, measurement or rendering.

Run these commands from the repository root in PowerShell to create a separate speech environment. If an existing interpreter already has these dependencies, set `CUE_PYTHON` to that executable. The default is `py -3.11` on Windows or `python3` elsewhere.

```powershell
py -3.11 -m venv .cue\speech
$env:CUE_PYTHON = (Resolve-Path '.cue\speech\Scripts\python.exe').Path
& $env:CUE_PYTHON -m pip install -r src\sound\requirements.txt
& $env:CUE_PYTHON -B src\sound\evidence.py --install
```

The last command downloads only the two pinned model snapshots into the Hugging Face cache. Keep the same `HF_HOME` when preparing offline. The inference worker sets `HF_HUB_OFFLINE=1` and refuses missing models. On this workstation, the existing Python 3.11 environment and the default cache already contain the required dependencies and weights.

| Evidence | Engine | Pinned revision |
| --- | --- | --- |
| Speech windows | Silero VAD bundled in faster-whisper | 1.2.1 |
| Multilingual transcription | Systran/faster-whisper-small, CPU int8 | `536b0662742c02347bc0e980a01041f333bce120` |
| English word alignment | Xenova/wav2vec2-base-960h, FP32 ONNX | `a19f851b3d42865797e410752b4c570c871e4825` |

## A word remains editable

With a registered desk take, the following Cue block requests the second supported use of a repeated word.

```cue
talk = footage("desk", src=[0s,13s])
speech = speech_align(talk, language="en")
beat = word("head", in=talk, nth=2)
hit = event(beat.start - 2f, peak=7f, release=18f)
```

Apply the block, prepare the speech binding and inspect the resulting tokens before delivering. A different source needs its own observed word or token ID. A registered `tokens` array of `{id?, original, startSample, endSample, speaker?, score?}` takes precedence. Times use the common presentation clock in samples at 48,000 Hz. Speaker labels come only from supplied assignments. Labels may be omitted. The optional untimed `transcript` uses English CTC alignment. Unsupported languages and weak labels stay unresolved. For reliable non-English correction, supply timed tokens.

The local recognizer gets a separate mono 16 kHz analysis copy, including at most half a second of context at each end. It preserves raw word and segment observations. English CTC uses a monotone path with blank transitions and a per-word geometric mean over nonblank label probabilities. Independent spans scoring at least .6 may refine overlapping provider timings. Raw segment log probabilities never become word scores. A weak alignment remains in review metadata. A supported provider timing may still stand, while a contradicted one remains unresolved. Automatic timing is a measurement with finite resolution. A 48 kHz coordinate does not imply sample-accurate word recognition.

The gap after a word comes from the union of voice activity and aligned intervals. Silent media, a missing audio stream and an unresolved speech interval are distinct. The local worker labels these states explicitly. A token peak uses 25 ms RMS windows on a 5 ms grid over voiced support. Transient detection compares 1024-sample Hann spectra on a 240-sample grid per channel, uses a 400 ms local median and three median absolute deviations, then refines attacks in the waveform. It suppresses weaker events within 50 ms.

## Privacy and recovery

The default speech provider is local. A caller choosing `provider="groq"` must also authorize `"speech"` for that preparation request. This optional path uses the [Groq transcription API](https://console.groq.com/docs/speech-to-text) with `whisper-large-v3`, verbose JSON and word plus segment timestamps. Set `GROQ_API_KEY` in the backend process environment only. Requests may incur charges. No credentials belong in a project or evidence file.

A local VAD pass first excludes silent or unvoiced requests. Uploads contain a mono 16 kHz FLAC window bounded by the requested source range, with no original filename or picture. Longer requests use overlapping chunks and favor a join in observed silence. Overlapping hypotheses need compatible text, sample support and chronology. Ambiguous joins are reported. The receipt directory stores the response and a digest per window. An interrupted request with only a submission ticket returns `submission_uncertain` so a restart cannot submit it again. Local cancellation stops further publication. The synchronous endpoint cannot confirm whether an already-sent request was billed. No remote request was sent during acceptance.

## Production and delivery

- Supply all knots of each sound occurrence, including preroll, to the mixer. Every range uses the original half-open source and project boundaries on the 48 kHz grid. The decoder honors stream priming once. The studio input begins at sample 500.
- A normal-speed stereo occurrence at 0 dB and center pan preserves the decoded production PCM. Mono pan uses equal power. Positive speed changes use channel-linked waveform overlap and preserve isolated attacks at their mapped positions. Reverse and frozen production audio require explicit muting or detachment. Supported input layouts are mono or stereo.
- Gain and pan automation use the absolute sample clock. Fades use half-sine ramps. A discontinuous join receives up to 96 samples of in-span click protection. A continuous split preserves the unchanged recording. Ducking measures the mapped pre-fader signal over 20 ms and smooths gain reduction with 12 ms attack and 180 ms release. Range renders replay sidechain history.
- The WAV retains 32-bit float headroom. Inspect peak and clipped sample counts before exporting. The H.264 deliverable uses a 320 kb/s AAC target only when audio was requested. Verification checks all presentation timestamps, actual H.264 color metadata, MP4 edits, priming, decoded sample count, loudness, peak, signal-to-distortion ratio and 20 ms waveform correlation before atomic publication. An explicit silent stream stays distinguishable from absent sound.

## Replay on the supplied takes

```powershell
$env:CUE_TEST_SPEECH = '1'
node --import tsx --test tests/sound.test.ts tests/delivery.test.ts
node --import tsx tests/sound-proof.ts
node --import tsx tests/delivery-proof.ts
```

The last two commands are independent kernel regressions. Public editing and revision still go through `execute` or the Cue CLI. Both regressions default to the repository’s `_test` directory. An alternative fixture directory can be passed as the first argument. Inputs stay read-only. The generated local evidence includes transcripts. Keep it private.

| Run | Recorded finding |
| --- | --- |
| `_test/runs/C-audio/verified.json` | 261,600 production samples. Four range hashes matched the full mix through the join and mid-duck. A separate marker at source 12,345 landed at sample 56,017 in both PCM and decoded AAC. |
| `_test/runs/C-audio/kitchen.json` | Whisper extended a word across silence. Independent alignment and voice support establish the gap [239616,262200), covering 5.07–5.35 s. |
| `_test/runs/C-audio/desk.json` | Independent alignment placed two repeated anchors at samples 188,280 and 203,640 in the full-source run. A different inference window may produce different estimates. Bound evidence retains its original observations. |
| `_test/runs/C-audio/park.json` | Twenty supported tokens and one unresolved hypothesis. The studio stream was unvoiced, roof silent and aerial missing audio. |
| `_test/runs/A-delivery/desk.json` | Five closed GOPs. 150 fully decoded frames at 30 fps. Zero video timestamp drift. 240,000 decoded stereo samples. AAC priming 1,024, final padding 640, averaged sliding correlation above .999 on both channels. |
| `_test/runs/C-client/take-U2nkFu/observations.json` | Fresh public caller completed 72 requests, including a pinned repeated word, 5/4 recut, pause rejection, AAC marker, ducked mix and missing-versus-silent controls. The unchanged fractional split retained its PCM digest at sample 204185. A 0.005 ms source jump changed the digest and was click-protected. The mixed delivery decoded 101,702 samples with zero video drift, -14.8 LUFS, -4.4 dBFS true peak, 47.6 dB SDR and at least .995 20 ms correlation. |
