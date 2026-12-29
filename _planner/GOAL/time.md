# One cut, three clocks · Speech, source sampling and sound

The output is a function of an immutable edit and an instant. A word belongs to recorded audio. Its chosen use belongs to an occurrence. “Two frames earlier” belongs to the output. Resolve in that order.

## 1. Build an exact sampling map

- Use reduced rational seconds until a device requires an integer sample or a floating point transform. Parse decimal literals as integers over powers of ten. `ms` divides by 1000. At rate P/Q, `nf` is nQ/P seconds. A time literal in an instant slot is relative to project zero. A duration is not an instant.
- Parse original PTS, DTS, stream time bases, edit lists, display matrix and skip/priming metadata. Map all streams to one presentation origin. Do not independently zero each stream. Preserve packet identity and display order separately. Decode dependency frames even if marked discard. Never present them. Store valid presentation spans `[start,end)`, clipped by stream edits and the declared end. For missing timing use decoded best-effort PTS only when verified against the stream. Otherwise surface `timing_missing`.
- For display choose the presentable frame whose interval contains the source time, using a binary search for the greatest start ≤ t. Do not jump early at the midpoint between PTS. Resolve duplicate starts using decoder presentation order and discard flags. A real gap stays a gap. Pass a source sample ID to every picture, mask, depth and decode consumer. A pixel-perfect matte at the wrong timestamp is still wrong.
- For range `[a,b)` include the project grid samples in that range. For a zero-origin grid the frame indexes are `ceil(aP/Q) … ceil(bP/Q)−1`. At a final partial frame use the exact requested end for the presentation edit. For a video subrange require frame-aligned start or return the adjacent legal starts. Stills allow exact subframes. Use the corresponding 48,000 Hz index interval for PCM. Round boundaries once from absolute times. At 30000/1001 fps the average samples per frame is 1601.6. Never add 1602 repeatedly.

## 2. Footage and recuts

`footage(asset, src, at, rate, map, audio, show, fit, parent, pos, scale, until)` creates an occurrence. Defaults are the full video stream, parent start, rate 1, production audio when present, direct picture enabled and center cover. `show=false` provides live picture views without painting the occurrence itself. A silent video is a valid picture. Requesting nonexistent audio explicitly gives `stream_missing`. `until` may shorten available mapped time, never extend missing media.

A simple occurrence maps `s=s0+r(t−at)` on `[at,at+(s1−s0)/r)` for positive r. `src=[s0,s1]` is source time. For reverse and freeze use an explicit map. Each point is `(local project duration, absolute source instant)`. Segments are played in declaration order. Local times increase strictly within a segment and adjoining endpoints coincide. Source times can jump between segments. The next segment owns the join. Validate ranges at every sampled end, including a reverse start, before decoding.

```cue
talk = footage("desk", src=[2s,26s])
insert = footage("aerial", src=[1s,3s], at=talk.start + 6s, audio=false)
```

```cue
change: talk.map = {intro:[(0s,2s),(4s,6s)], answer:[(4s,9s),(21s,26s)]}
```

This removes [6,9) from the take. Its production sound loses exactly the same interval. Insert time remains six seconds after the start. If the insert should follow a sentence, bind it to a word. For a rate ramp add knots to the same segment. Each adjacent pair determines its own slope. Preserve exact endpoints when interpolating. An explicit map replaces the simple range and rate together. A later `src` setter on a multisegment map must replace the map explicitly. A simple slip keeps duration and moves source endpoints. A split is two named, adjacent map segments sharing source lineage. Changing `at` translates all segments as a unit.

For a token source instant s in a positive segment with knots (u₀,s₀),(u₁,s₁), resolve `at+u₀+(s−s₀)(u₁−u₀)/(s₁−s₀)` first. Add project offsets afterwards. A token cut through the middle, removed, repeated onto multiple branches or held over an interval requires `anchor_cut`, `anchor_removed`, `anchor_ambiguous` or `anchor_held`. Include candidate segments. A reverse point marker is invertible on a nonzero slope. Speech intervals on reverse audio require an explicit authored instant. Never silently bind a repeated word again.

## 3. Speech and other evidence

| Expression | Selection and result |
|---|---|
| `speech_align(talk, transcript="copy", language="en")` | Optional explicit request. A token query requests the same evidence lazily. A registered timed transcript takes priority over inference. |
| `word("why", in=talk, speaker="host", nth=2)` | Second spoken occurrence in the chosen play range on first bind. Omit `in` only for one dialogue occurrence. Omit `nth` only for a unique match. `word(in=talk,token="w34")` selects a known ID. |
| `word("why").start`, `.mid`, `.end`, `.peak` | Mapped start, source midpoint, mapped exclusive endpoint and strongest supported voiced energy. Bare word in an instant slot means start. |
| `pause(after=beat,min=180ms)` | First observed speech-free gap after that token satisfying the minimum source duration. Read `start` or `end`. A cut that closes the gap invalidates it. |
| `transient(in=sting,nth=1)` | Map an onset through an existing occurrence. A quoted asset name selects the original source sample before placement. |

A soundless stream, a stream containing silence and a stream with unresolved words are three distinct results. Do not send known silence to transcription. For a supplied untimed transcript align to the actual speech and keep unmatched tokens unresolved.

**Preparation path.** Decode a mono 16 kHz analysis copy with an exact source-sample map, leaving production audio untouched. Run local voice activity detection. For requested speech ranges use [Groq Whisper](https://console.groq.com/docs/speech-to-text) `whisper-large-v3`, `verbose_json` and both word and segment granularities. Preserve raw provider spans and metadata. Cut long requests on silence with overlap, retain absolute PTS offsets and reconcile duplicate words by overlap, neighboring text and chronological order. Keep uncertain joins unresolved. Segment log probability is not a word alignment score.

For supplied copy or ambiguous boundaries use language-appropriate CTC alignment against the original samples. Use wav2vec2 ASR base 960h for English when supported. Align the normalized symbol sequence with blank transitions through a monotone maximum log-probability path. Map symbols back to original words. Retain the geometric mean of aligned nonblank probabilities and flag values below .6 for review. If unsupported, return the unresolved span or accept an explicit corrected timed token. Never space unknown words evenly. Preserve original provider timing provenance when it is sufficient.

**Token table.** Persist `id, original, normalized, sampleRate, startSample, endSample, peakSample?, speaker?, provider, score?, sourcePTS, evidenceDigest`. Case fold and normalize Unicode, separate punctuation and preserve an offset map. Never invent speaker identities. Match correction revisions by unique monotone overlap of text and observed spans. Persist each chosen token's ID and segment. If deleting the earlier occurrence makes a formerly second word the only one left, it still drives its original graphic. A speaker query requires known speaker assignments.

**Acoustic events.** Compute 25 ms RMS windows at 5 ms hops over voiced support, with the earliest maximum as peak. Pauses are observed gaps in the union of voice activity and aligned intervals. No synthetic silence from trimming. For transients take 1024-sample Hann windows at 240-sample hops on the 48 kHz analysis grid. Sum positive changes in log-magnitude across bins, pick maxima above a 400 ms rolling median plus three median absolute deviations and suppress weaker peaks within 50 ms. Exclude the artificial onset of a decoded window. Store strength, channel and original sample. Insufficient evidence fails just the requested anchor.

## 4. Sample-accurate production audio

`sound(asset, at, src, sync, gain, pan, duck, reduction, fade)` places a separate source once. Default gain 0 dB, pan 0, fades zero, no duck. `sync` is an asset-local marker inside `src`. Start reading early enough for that marker to land exactly at `at`. Keep pre-roll across range renders. `compose.video` is picture only. An overlap really mixes active sound occurrences. A picture transition never adds a second production voice.

```cue
voice = footage("desk", src=[0s,12s])
cut = word("example", in=voice)
accent = sound("click", sync=transient(in="click", nth=1), at=cut - 1f, gain=-9)
bed = sound("ambience", duck=voice, reduction=8, gain=-18, fade=[80ms,160ms])
```

Here `example` denotes an actual selected token and `click` and `ambience` registered audio inputs. Proof runs must choose real evidence and log the resulting concrete block.

1. Translate occurrence spans to exact output sample boundaries using the same map as picture. Decode with filter context. For positive retiming use pitch-preserving time stretch with overlap-add, factoring unsupported ratios into stages. Reconcile every knot to its target sample count, using nearby phase-coherent overlap and cropping guard samples. Reverse and frozen production sound require an explicit decision to detach or mute. Do not repeat a single sample as a tone.
2. Mix stereo float at 48 kHz. Apply gain `10^(dB/20)` and automation at sample time. For mono, pan angle `(pan+1)π/4`, left cosine and right sine. For stereo preserve unity at center, attenuate the opposite channel by `cos(|pan|π/2)`. Fade endpoints use half-sine ramps. Apply equal-power overlapping fades only where authored. Protect edit joins from clicks with short in-span edge ramps where there is a discontinuity, never change duration or fade across contiguous unedited audio.
3. Duck from the mapped voice **pre-fader** 20 ms RMS. Map −42…−24 dBFS linearly onto 0…specified reduction in dB, clamp and smooth with 12 ms attack, 180 ms release using `exp(−1/(48000τ))`. Reject cyclic sidechains. Restore exact state from a revision-bound checkpoint or replay context. A range starting mid-word must agree with that interval of a full mix.
4. Preserve headroom and report clipping. Loudness normalization is an explicit mastering choice. Delay, filter state, sound tails and sample-rate converter latency belong in range dependency support. Compensate AAC priming once. Compare decoded output to PCM with aligned waveform statistics and transient offsets as specified in [proof.md](proof.md).
