# Cue sound and speech

A recording has one clock. The speaker’s word, the PCM sent to the mixer and the decoded MP4 must agree on when a source event occurred. A trim, split or speed change alters its mapping to the film. The source measurements remain pinned.

## Word timing

Use `prepare` with target `speech:clipId`, a project range and `allowRemote:["speech"]`. The only speech provider is Groq `whisper-large-v3`. Set `GROQ_API_KEY` outside the project. A cache miss without authorization cannot submit audio. Requests may incur charges.

Cue sends a mono 16 kHz FLAC limited to the requested window. The response includes word and segment timestamps. Cue stores receipts, reconciles overlapping hypotheses and maps the times to the production clock. A 48 kHz coordinate does not imply sample-accurate speech recognition. Use the token anchors from `inspect` to distinguish repeated words. Silence, ambiguous timings and a missing stream have separate diagnostics.

## Production and delivery

- Supply all knots of each sound occurrence, including preroll, to the mixer. Every range uses the original half-open source and project boundaries on the 48 kHz grid. The decoder honors stream priming once. The studio input begins at sample 500.
- A normal-speed stereo occurrence at 0 dB and center pan preserves the decoded production PCM. Mono pan uses equal power. Positive speed changes use channel-linked waveform overlap and preserve isolated attacks at their mapped positions. Reverse and frozen production audio require explicit muting or detachment. Supported input layouts are mono or stereo.
- Gain and pan automation use the absolute sample clock. Fades use half-sine ramps. A discontinuous join receives up to 96 samples of in-span click protection. A continuous split preserves the unchanged recording. Ducking measures the mapped pre-fader signal over 20 ms and smooths gain reduction with 12 ms attack and 180 ms release. Range renders replay sidechain history.
- The WAV retains 32-bit float headroom. Inspect peak and clipped sample counts before exporting. The H.264 deliverable uses a 320 kb/s AAC target only when audio was requested. Verification checks all presentation timestamps, actual H.264 color metadata, MP4 edits, priming, decoded sample count, loudness, peak, signal-to-distortion ratio and 20 ms waveform correlation before atomic publication. An explicit silent stream stays distinguishable from absent sound.
