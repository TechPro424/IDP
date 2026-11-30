# Slop Filter — architecture

A browser extension that estimates, entirely on the user's machine, whether a YouTube
video looks like *synthetic narration over attention-fragmenting, low-substance video*.

Two things to hold on to while reading:

1. **Nothing leaves the browser except a request for the video's own captions.**
   The content script asks `www.youtube.com` for the video's own transcript and caption
   track — same origin, same video, the same bytes the player would load. No telemetry, no
   remote scoring, no video ID or feature sent anywhere, ever.
2. **Every number is an uncalibrated proxy.** `S`, `H`, and the confidence percentage are
   heuristics chosen to be monotone and explainable — not trained, not validated. The
   extension says "likely", never "is".

---

## 1. The whole thing in one picture

```
  YouTube page (https://www.youtube.com/*)
            │
            ▼
  content.js — observes the page, captures one 8 s window
            │
            ├── audio  : AnalyserNode, 48 kHz ────────────┐
            ├── frames : 64×36 canvas at 6 fps ───────────┼──► raw features
            └── text   : full caption track + duration ───┘
            │
            │  chrome.runtime.sendMessage({ type: 'scoreVideo', features })
            ▼
  background.js — scoring, no I/O
            │
            │  deriveSubScores() → S, Hatt, Hsub
            │  computeH() · confidence() · decide() · explain()
            ▼
  verdict ──► overlay card (closed Shadow DOM)
```

Shared, dependency-free TypeScript does the real work:

```
packages/features   signal → numbers        (audio, visual, text, hashing, config)
packages/scoring    numbers → verdict       (sub-scores, fusion, thresholds)
packages/extension  browser plumbing        (content, background, UI, settings)
```

`packages/features` and `packages/scoring` import nothing browser-specific, which is why
they run in three places: the extension, a Node CLI (`packages/features/scripts/cli.ts`),
and the test suite.

---

## 2. File map

| File | Lines | What it owns |
|---|---:|---|
| `packages/extension/content.ts` | 534 | Observation, capture, overlay, navigation, feedback |
| `packages/extension/background.ts` | 86 | Scoring, message handling |
| `packages/extension/state.ts` | 66 | Analysis phase machine, `pickActiveVideo` |
| `packages/extension/settings.ts` | 47 | Persisted settings, defaults, delete-all |
| `packages/extension/options.ts` + `.html` | 72 + 56 | Consent, sliders, annotation export |
| `packages/extension/popup.ts` + `.html` | 30 + 23 | On/off, "Analyze this video" |
| `packages/features/src/audio.ts` | 348 | VAD, pitch (YIN), loudness, pauses |
| `packages/features/src/visual.ts` | 114 | Shot detection, staticness |
| `packages/features/src/text.ts` | 70 | Entropy, TTR, repetition, gzip ratio |
| `packages/features/src/hash.ts` | 70 | SHA-256 video ID hashing (unused by the UI) |
| `packages/features/src/config.ts` | 67 | **All tuning constants, single source of truth** |
| `packages/scoring/src/proxies.ts` | 86 | Features → `S`, `Hatt`, `Hsub` |
| `packages/scoring/src/index.ts` | 160 | Fusion, `decide()`, `explain()` |
| `packages/scoring/src/model.ts` | 28 | Unfitted logistic prior + model version |

`packages/*/dist`, `node_modules` and `tests` are omitted. `packages/data` and
`packages/scripts` are research scaffolding and are **not** part of the shipped extension.

---

## 3. Lifecycle, step by step

```
IDLE ──video-observed──► OBSERVED ──scoring-start──► SCORING ──scoring-done──► VERDICT ──ui-shown──► UI
```

1. **Adopt.** Content script loads on `document_idle`. `loadSettings()` runs; if
   `enabled` or `consent` is false, nothing else happens — the extension is completely
   inert by default.
2. **Watch for playback.** `document.addEventListener('playing', onPlaying, true)`.
   Media events do not bubble, hence the capture phase. A timer is *not* used: on
   navigation the `<video>` element still belongs to the previous video, and a paused or
   blocked element captures silence.
3. **Adopt the id.** `onPlaying()` → `onNavigate()` reads `videoIdOf(location.href)`
   (watch `?v=` or `/shorts/<id>`). Same id as last time → stop.
4. **Capture.** `Promise.all([captureAudio(video), sampleFrames(video)])` — both are
   independent 8-second windows, so they run concurrently.
5. **Score.** Features go to the service worker; it derives sub-scores, decides, explains.
6. **Show.** BLOCK or REVIEW → overlay. ALLOW → nothing at all (no icon, no badge).
7. **Re-navigate.** `yt-navigate-finish` plus a 2 s `setInterval` poll catch SPA
   navigation, because YouTube fires no reliable event for every transition.

**Timing budget on a real video:** ~8.0 s of capture, ~1 ms of scoring, one overlay.
The user sees a dimmed page 8 seconds into playback.

**Nothing is remembered between analyses.** Every `playing` event starts a fresh
8-second capture — pausing and resuming, or returning to the same video, re-analyzes
rather than replaying an earlier verdict. The only guard is `analyzing`, which prevents a
second capture *overlapping* the first.

---

## 4. Audio path

```
<video> ──createMediaElementSource──► AnalyserNode(fftSize 2048) ──► ctx.destination
                                            │
                                     getFloatTimeDomainData() every 40 ms for 8 s
                                            │
                                     Float32Array (~380k samples @ 48 kHz)
                                            ▼
                                     extractAudioFeatures()
```

Why the analyser sits *in* the path to `destination`: a side branch that never reaches the
output is not guaranteed to be pulled by the audio graph, so it would read silence.

Details that matter:

- **`createMediaElementSource` may be called only once per element.** It is memoised in a
  `WeakMap` (`sourceCache`). Calling it twice throws; *not* re-caching silences the video
  permanently.
- **`source.connect(ctx.destination)` is restored in `finally`.** Without it, playback
  goes silent after analysis.
- **Muted → early exit** with "The video is muted — unmute it and analyze again", because
  a muted element feeds the analyser zeros, which is indistinguishable from "no speech".
- **Suspended context → early exit** ("The browser blocked audio until you interact with
  the page") — autoplay policy.
- **Ads**: an `adPlaying` flag (from `.ad-showing`) aborts the capture loop, so an ad's
  audio never becomes the video's score.

Then, per frame (2048-sample window, 512 hop):

| Feature | Meaning |
|---|---|
| `nSpeechSeconds` | frames above the adaptive speech gate × hop / rate |
| `voicedRatio` | fraction of frames that are voiced |
| `syntheticLikelihood` | the `S` input — see §6 |
| `avgPitch`, `pitchVariance`, `pitchMad`, `pitchDeviation` | YIN pitch contour |
| `jitter` | local period-to-period variation |
| `pauseCount/Mean/Variance`, `pauseCv` | gaps between voiced runs |
| `loudnessRangeDb`, `voicedLoudnessRangeDb` | p95−p5 of frame RMS, tonal dynamics |
| `avgFlatness`, `flatnessVariance` | spectral flatness (noise vs tone) |
| `avgCentroid`, `centroidVariance` | spectral brightness |
| `speechRatio`, `musicSuspected` | long-window aggregate |

**The speech gate is adaptive.** Frame RMS is computed once up front, then

```
speechThreshold = min(rmsThreshold, max(rmsFloor, p95(rms) × 0.1))
               = min(0.02,          max(0.004,     p95 × 0.1))
```

A fixed −26 dBFS gate sits *above* genuine quiet speech, which is how an audible talking
segment came back as "No speech detected". Keying the gate to the file's own loud level can
only ever *add* speech frames — `rmsThreshold` remains a ceiling — so loud content scores
exactly as before (the golden-fixture parity test covers this).

`missing = nSpeechSeconds < minSpeechSeconds (3)`. Three, not five: an energy VAD counts
*only* voiced frames, and real narration spends ~45 % of an 8 s window in pauses and music
beds — a 5 s gate never fits, which is the other half of the same bug.

The capture loop also logs, in the page console:

```
[slop-filter] audio peak 0.2248 · speech 4.59s · dyn 21.5dB (voiced 9.4dB) · 290816 samples @ 48000Hz
```

`peak ≈ 0` with 48 kHz samples means the element is cross-origin tainted (DRM, or a
YouTube change) — the honest failure signal.

---

## 5. Visual and text paths

**Frames** — `sampleFrames()` draws the playing element into a 64×36 canvas at 6 fps for
8 s (~48 frames), reading `getImageData`. `drawImage`/`getImageData` are wrapped in
`try/catch`: a tainted canvas throws `SecurityError`, and without the guard that would kill
the whole analysis. On failure it logs and returns the frames gathered so far, so scoring
continues on audio alone.

`VisualAnalyzer` then computes, on luma histograms:

| Feature | Meaning |
|---|---|
| `shotCount`, `cutsPerMinute` | shot boundaries (histogram distance > running mean + 3σ, floor 12, ≥3 frames apart) |
| `asiMeanFrames`, `asiCV` | average shot interval, and how *regular* it is |
| `staticFrameRatio` | frames nearly identical to their predecessor |
| `meanInterFrameDiff` | overall motion |
| `colorHistogram` | coarse 8-bin summary |

**Text** — the *whole* video, not the 8 s window. Four sources, best first:

1. **The transcript panel.** `yt-transcript-segment-renderer` / `ytd-transcript-segment-renderer`
   rows (both names are in the wild; `.segment-text` then `.yt-core-attributed-string`). If
   the panel is closed
   we open it (expand the description, click "Show transcript") and read what the page
   rendered. This is the path that works: the panel has the session the endpoint below
   demands.
2. **The transcript endpoint.** `POST /youtubei/v1/get_transcript` with the InnerTube key and
   the `getTranscriptEndpoint.params` the page itself built. Answers
   `400 FAILED_PRECONDITION` — "Precondition check failed" — to a replayed request no matter
   how faithful the params, key and client version are. Kept because it costs one request and
   may come back.
3. **The caption track.** `captionTracks[]` from `ytInitialPlayerResponse`, human track
   preferred over `kind: 'asr'`, fetched with `&fmt=json3`. On real YouTube this answers
   **200 with an empty body** (proof-of-origin wall).
4. **On-screen captions** (`.ytp-caption-segment`), then the title alone.

Each step logs why it was skipped, and the chosen source rides along with the features:
`inputs text 8123ch (panel)`. The panel scrolls lazily on very long videos, so a 2-hour
transcript is the first few hundred lines, not all of it.

Under 200 characters total is treated as absent: a title is not a transcript. Features:
token entropy, type-token ratio, repeated 3-gram ratio, gzip ratio (compression ≈
redundancy), sentence-length variance, and — given `video.duration` — `wordCount` and
`wordsPerMinute`.

`wordsPerMinute` feeds `Hsub` as its own term (`rateExcess = clamp01((wpm − 200) / 200)`,
weight 0.3). Without it a 400 wpm read scores *well* on the other text features, because a
fast read has high entropy and a wide vocabulary: the proxy would reward the thing it is
supposed to catch. A rate also cannot be measured from an 8 s window, which is why the
transcript is fetched for the whole video.

---

## 6. From features to `S`, `Hatt`, `Hsub`

All three live in `packages/scoring/src/proxies.ts` and are clamp01'd. Weights renormalise
over whichever terms exist, so a missing modality yields `undefined` rather than zero.

**S — synthetic narration** (`packages/features/src/audio.ts`):

```
speechPresence = min(1, voicedRatio / 0.6)
pitchFlat      = 1 − min(1, (pitchMAD / avgPitch) / 0.06)
jitterFlat     = 1 − min(1, jitter / 0.02)
pauseFlat      = 1 − min(1, pauseStdDev / max(pauseMean, 0.2))
monotone       = 1 − min(1, voicedLoudnessRangeDb / 12)

S = 0.4·speechPresence + 0.2·pauseFlat + 0.2·monotone + 0.1·pitchFlat + 0.1·jitterFlat
```

Read it as: *is there continuous speech (40 %), and does it sound flat and metronomic?*
Each flatness term is 1.0 for a machine and ~0.3–0.5 for a lively human.

**Hatt — attention fragmentation:**

```
cuts           = min(1, cutsPerMinute / 40)
cutRegularity  = 1 − min(1, asiCV)        # metronomic editing, not human bursts
pauseRegularity= 1 − min(1, pauseCV)      # TTS pauses on a clock
speechDensity  = voicedRatio              # no room to breathe

Hatt = blend(cuts 0.6, cutRegularity 0.25, pauseRegularity 0.15, speechDensity 0.2)
```

`speechDensity` is the same number as `nSpeechSeconds / windowSeconds`, so it needed no new
sensor — it is what makes a 400 wpm story-read over a *static image* register as pressure.

**Hsub — substance deficit:**

```
entropy     = min(1, tokenEntropy / 5)      # ~5 bits ≈ varied language
density     = 0.6·entropy + 0.4·(1 − repeatedNgramRatio)·(0.5 + 0.5·TTR)
textDeficit = 1 − density                   # absent when no text
Hsub        = blend(textDeficit 0.7, staticFrameRatio 0.3)
```

The 0.3 weight on `staticFrameRatio` is why a fixed-camera human video can reach
`Hsub = 1.0` when captions are missing: a static frame stream *is* a slide deck to this
proxy. It is a known false-positive shape, not a bug in the arithmetic.

---

## 7. Verdict

```
H        = 0.65 · max(Hatt, Hsub) + 0.35 · mean(Hatt, Hsub)     # weighted max
margin   = min(S, H)                                            # decision margin
confidence = 0.7 · S + 0.3 · H                                  # the % on the card
```

Weighted max, not the mean: a wall of narration over a slide deck is harm even when one
proxy reads mild. A pure mean diluted real evidence (Hsub 0.98 → H 0.63).

`decide()`, in this order:

| Condition | Verdict |
|---|---|
| `S` missing | `treat_safe` → ALLOW, else REVIEW (**never** BLOCK) |
| `H` missing | REVIEW |
| `S ≥ tauS` **and** `H ≥ tauH` | **BLOCK** |
| `margin ≥ tauS − grayBand` (and below `tauS`) | REVIEW |
| otherwise | ALLOW |

Defaults: `tauS = tauH = 0.6`, `grayBand = 0` — so in practice the rule is exactly
`S ≥ 0.6 && H ≥ 0.6`. The band exists for after calibration; at 0.1 on uncalibrated
scores it flagged known-human videos sitting 0.04 under the line.

The band is one-sided and evaluated *after* the BLOCK test. Both details are deliberate:
a symmetric band checked first silently raises the block line to `tau + band`, which is
how "both scores at the threshold" produced no block.

`explain()` renders the "Why?" rows with hard cuts at 0.6 — those labels are **independent
of `tau`**, so a card can read "Normal pacing" while the verdict is BLOCK. The verdict
uses `H` (the blend), the label uses `Hatt`.

---

## 8. What the user sees

A closed shadow root on `<div id="slop-filter-overlay">`, so page CSS cannot restyle the
card and the card cannot leak styles into YouTube.

```
┌──────────────────────────────────────────┐
│ Likely synthetic narration               │  BLOCK
│ Confidence 72%. Playback is never        │
│ interrupted — Show anyway.               │
│                                          │
│ ▸ Why am I seeing this?                  │  <details>, collapsed
│     Synthetic narration: Likely synthetic│
│     Attention fragmentation: High (rapid)│
│     Substance deficit: Low substance     │
│                                          │
│ [Show anyway] [This looks fine] [It is slop]
└──────────────────────────────────────────┘
```

- **Show anyway** dismisses and un-dims; it is the only way out, and it always works.
- **This looks fine / It is slop** append `{kind, videoId, ts}` to
  `chrome.storage.local.feedback`. Local only, never uploaded. There is no contribution
  path anywhere in the codebase.
- REVIEW uses the same card with "Possibly synthetic narration".
- ALLOW shows nothing at all.
- Accessibility: keyboard focusable, `aria` labels, `prefers-reduced-motion`,
  `forced-colors`, and a reduce-motion setting that disables the blur transition.

**Playback is never blocked.** This is a product guardrail, not an oversight: the card is
advisory and dismissible by design. "BLOCK" means "strongest advisory", not "stopped".

---

## 9. Settings and privacy

`chrome.storage.local` only. Defaults are deliberately inert: `enabled: false`,
`consent: false`.

| Setting | Default | Effect |
|---|---|---|
| `consent` | `false` | gate; without it the popup refuses to enable |
| `enabled` | `false` | master switch, checked before any capture |
| `tauS`, `tauH` | `0.6` | BLOCK thresholds |
| `grayBand` | `0` | REVIEW band width below the line |
| `missingModalityPolicy` | `suspend` | no speech → REVIEW (vs `treat_safe` → silence) |
| `annotation`, `annotationConsent` | `false` | post-BLOCK `window.prompt` note, exported as JSON |
| `reduceMotion` | `false` | no blur/transition |

Manifest permissions: `storage`, `activeTab`, and `host_permissions:
["https://www.youtube.com/*"]`. Nothing else — no `optional_host_permissions`, no
broad host access, no `<all_urls>`. CSP is `script-src 'self'`.

"Delete all stored data" clears settings, annotations and feedback. Verdicts were never
persisted, so there is nothing else to clear.

---

## 10. Message protocol

One request/response pair plus two commands.

```ts
// content → background
{ type: 'scoreVideo', videoId: string, url: string, features: FeatureResult }

// background → content
{
  verdict: 'ALLOW' | 'REVIEW' | 'BLOCK',
  srs?: number,                 // the confidence % shown on the card
  H?: number,
  subScores?: { S?, Hatt?, Hsub? },
  reasons: { label: string, value: string }[]   // "Why?" rows
}

// popup → page
{ type: 'startAnalysis' }        // re-run on the current video

// reserved / used by the test harness
{ type: 'enableFilter', enabled: boolean }
```

The reply type is exported (`VerdictReply`) and imported by the content script, because a
silent field rename (`srs` vs `SRS`) previously made the card print "not enough signal"
while the console said BLOCK.

---

## 11. Build, load, verify

```bash
pnpm --filter slop-filter-extension build     # → packages/extension/dist (Chrome, MV3)
```

`dist/content.js` is bundled as a **self-contained IIFE** (~41 KB) so the content script
needs no module loader. `scripts/check-bundle.mjs` fails the build if `content.js`
contains ESM syntax, if any manifest-referenced file is missing, or if `content.js`
exceeds its **60 KB budget** (currently 41.1 KB of 61.4 KB).

Load: `chrome://extensions` → Developer mode → **Load unpacked** → `packages/extension/dist`.

Checks that exist and are cheap:

```bash
pnpm test                                      # 14 suites, no browser needed
npx playwright test packages/extension/tests/content.browser.spec.ts   # 7 browser tests
npx tsc --noEmit
```

The browser tests serve a local fixture page — they never touch youtube.com.

---

## 12. Demo script (3 minutes)

1. `chrome://extensions` → reload the extension. **A rebuild requires this**; otherwise an
   old content script stays live in your open tabs.
2. Options → consent ✓, enabled ✓, Save. (Gray band 0, tau 0.6/0.6 if you have touched
   them.)
3. Reload the YouTube tab. Open the target video, press play.
4. ~8 s later the card appears. Console shows the two `[slop-filter]` lines: capture stats,
   then `verdict BLOCK srs=… S=… Hatt=… Hsub=…`.
5. Click **Why am I seeing this?** — three rows, one per sub-score.
6. Click **Show anyway** — dim lifts, playback never stopped.
7. Second video (known human) — nothing happens. Absence of a card is the false-positive
   story.
8. Popup → **Analyze this video** re-runs on the current tab without reloading.

Talking points the numbers support: everything is local (the only request is for the
video's own caption track, same-origin),
opt-in and consent-gated, verdicts explainable per sub-score, playback never interrupted,
and the whole classifier is ~870 lines with no ML dependency.

---

## 13. Honest limits (worth saying out loud)

| Limit | Consequence |
|---|---|
| `S`, `Hatt`, `Hsub` are hand-written heuristics | Hard cuts at 0.6 are arbitrary; nothing is calibrated to labels |
| No trained model | `packages/scoring/model.json` is an unfitted prior (`nTrain: 0`) |
| 8-second window | A verdict can change with the slice; a quiet intro reads as "no speech" |
| Energy VAD | Music and room tone count as speech; a whisper may still not |
| `staticFrameRatio` 0.3 weight | Fixed-camera human video with no captions can reach `Hsub = 1.0` |
| No text under 200 chars | Talk-with-title only loses the text modality entirely |
| A transcript needs captions to exist | No caption track at all falls back to on-screen captions, then to the title alone |
| Frame sampling on the main thread | 64×36 blits, ~1 ms every 166 ms; acceptable, not free |
| `[slop-filter] audio peak 0.0000` | Cross-origin/DRM element — audio features are meaningless |
| Re-analysis on every `playing` | Pause/resume costs another 8 s window and can show a different verdict |
| No calibration data | Thresholds are defaults, not findings; any precision/recall number would be invented |

What would move these from "proxy" to "measurement": a labeled set on the rubric in
`docs/rubric/`, generator- and speaker-disjoint splits, then
`packages/scripts/train-model.py` → `model.json` and `compute-thresholds.py` →
`thresholds.json`. Until then the extension is a demonstration of the *mechanism*, and the
UI wording is chosen to match that.
