// Content script: detect the video, sample audio/frames/captions locally,
// score locally (via the background), and show an advisory overlay.
import { extractAudioFeatures } from '../features/src/audio.js';
import { VisualAnalyzer } from '../features/src/visual.js';
import { extractTextFeatures } from '../features/src/text.js';
import type { FeatureResult } from '../features/src/index.js';
import { videoIdOf } from '../features/src/hash.js';
import { collectTranscriptSegments, joinTranscript } from '../features/src/transcript.js';
import { nextPhase, pickActiveVideo, type Phase } from './state.js';
import { loadSettings, saveSettings, type Settings } from './settings.js';
import type { VerdictReply } from './background.js';

declare const chrome: any;

const OVERLAY_ID = 'slop-filter-overlay';
const ANALYSIS_MS = 8000;
const FRAME_RATE = 6;
/** Below this, the text is a title with nothing behind it — treat as missing. */
const MIN_TEXT_CHARS = 200;
const FRAME_MS = 1000 / FRAME_RATE;


let settings: Settings;
let phase: Phase = 'IDLE';
let currentVideoId = '';
let analyzing = false;
let adPlaying = false;
let wasEnabled = false;

/**
 * Phase transitions go through the reducer in state.ts so the plan's ordering
 * (IDLE → OBSERVED → … → VERDICT → UI) is enforced in one place. The CACHE_CHECK
 * and BLOOM legs live inside the background worker, which consults the local
 * verdict cache before deciding. No network calls of any kind.
 */
function apply(event: Parameters<typeof nextPhase>[1]): void {
  phase = nextPhase(phase, event);
}

function send(message: any): Promise<any> {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(message, (r: any) => {
        if (chrome.runtime.lastError) {
          console.warn('[slop-filter] background unavailable:', chrome.runtime.lastError.message);
          resolve(undefined);
          return;
        }
        resolve(r);
      });
    } catch {
      resolve(undefined);
    }
  });
}

// ---- overlay -----------------------------------------------------------------

// Cached because the shadow root is closed: `element.shadowRoot` is always null,
// so re-querying the document would stack a second host on top of the first.
let overlayRoot: ShadowRoot | null = null;
let noticeMode = false;

function overlay(): ShadowRoot | null {
  if (overlayRoot?.host.isConnected) return overlayRoot;
  const host = document.createElement('div');
  host.id = OVERLAY_ID;
  const root = host.attachShadow({ mode: 'closed' });
  root.innerHTML = `
    <style>
      :host { all: initial; }
      .card {
        position: fixed; top: 16px; right: 16px; z-index: 2147483647; width: 300px;
        background: #1f2430; color: #f2f4f8; border: 1px solid #3a4256; border-radius: 10px;
        padding: 14px; font: 13px/1.45 system-ui, sans-serif; box-shadow: 0 8px 28px rgba(0,0,0,.45);
      }
      .dim {
        position: fixed; inset: 0; z-index: 2147483646; pointer-events: none;
        background: rgba(6, 8, 12, .28); opacity: 0; transition: opacity .25s ease;
      }
      .dim.on { opacity: 1; }
      .dim.no-motion { transition: none; opacity: 1; }
      .card.review { border-color: #8a6d1f; }
      .card.block { border-color: #8f3b3b; }
      h2 { margin: 0 0 4px; font-size: 15px; }
      .sub { color: #a9b2c3; margin: 0 0 10px; font-size: 12px; }
      details { margin-bottom: 10px; }
      summary { cursor: pointer; color: #cfd6e4; }
      ul { margin: 6px 0 0; padding-left: 16px; }
      li { margin: 2px 0; }
      .row { display: flex; gap: 6px; flex-wrap: wrap; }
      button {
        flex: 1; min-width: 84px; padding: 6px 8px; border-radius: 6px; cursor: pointer;
        border: 1px solid #4a5468; background: #2b3242; color: #f2f4f8; font: inherit;
      }
      button.primary { background: #3a6ea5; border-color: #3a6ea5; }
      @media (prefers-reduced-motion: reduce) { .card { transition: none; } }
      .card.no-motion { transition: none; }
      @media (prefers-contrast: more) { .card { border-width: 2px; } #fine { opacity: 1; } }
      @media (forced-colors: active) {
        .card { background: Canvas; color: CanvasText; border: 1px solid CanvasText; }
        button { background: ButtonFace; color: ButtonText; border: 1px solid ButtonText; }
      }
    </style>
    <div class="dim" aria-hidden="true"></div>
    <div class="card" role="dialog" aria-live="polite" aria-label="Slop Filter advisory">
      <h2 id="title"></h2>
      <p class="sub" id="sub"></p>
      <details><summary>Why am I seeing this?</summary><ul id="reasons"></ul></details>
      <div class="row">
        <button class="primary" id="show" aria-label="Show anyway">Show anyway</button>
        <button id="fine" aria-label="This looks fine">This looks fine</button>
        <button id="slop" aria-label="It is slop">It is slop</button>
      </div>
    </div>`;
  root.querySelector('#show')!.addEventListener('click', () => {
    const notice = noticeMode;
    dismiss();
    if (!notice) recordFeedback('show_anyway');
  });
  root.querySelector('#fine')!.addEventListener('click', () => {
    dismiss();
    recordFeedback('false_positive');
  });
  // Local-only, never uploaded (plan §7.4): the user agreeing is the one signal
  // we cannot compute ourselves.
  root.querySelector('#slop')!.addEventListener('click', () => {
    dismiss();
    recordFeedback('confirmed_slop');
  });
  document.documentElement.appendChild(host);
  overlayRoot = root;
  return root;
}

/**
 * Dim the page behind the advisory (plan §7.4). Pointer-events stay off, so
 * playback controls keep working — this is a nudge, not a blocker.
 */
function setDim(root: ShadowRoot, on: boolean): void {
  const dim = root.querySelector('.dim') as HTMLElement | null;
  if (!dim) return;
  if (settings.reduceMotion) dim.classList.add('no-motion');
  dim.classList.toggle('on', on);
}

function dismiss(): void {
  document.getElementById(OVERLAY_ID)?.remove();
  overlayRoot = null;
  noticeMode = false;
  apply('dismissed');
}

function showOverlay(verdict: string, srs: number | undefined, reasons: { label: string; value: string }[]): void {
  if (phase === 'UI') return;
  const root = overlay();
  if (!root) return;
  noticeMode = false;
  const card = root.querySelector('.card') as HTMLElement;
  card.classList.toggle('block', verdict === 'BLOCK');
  card.classList.toggle('review', verdict !== 'BLOCK');
  if (settings.reduceMotion) card.classList.add('no-motion');
  (root.querySelector('details') as HTMLElement).hidden = false;
  (root.querySelector('#fine') as HTMLElement).hidden = false;
  (root.querySelector('#slop') as HTMLElement).hidden = false;
  (root.querySelector('#show') as HTMLElement).textContent = 'Show anyway';
  (root.querySelector('#title') as HTMLElement).textContent =
    verdict === 'BLOCK' ? 'Likely synthetic narration' : 'Possibly synthetic narration';
  (root.querySelector('#sub') as HTMLElement).textContent =
    srs === undefined
      ? 'Advisory only — not enough signal to be confident. Your call.'
      : verdict === 'BLOCK'
        ? `Confidence ${Math.round(srs * 100)}%. Playback is never interrupted — Show anyway.`
        : `Advisory only (confidence ${Math.round(srs * 100)}%). Not a takedown — your call.`;
  const list = root.querySelector('#reasons') as HTMLElement;
  list.innerHTML = '';
  for (const r of reasons) {
    const li = document.createElement('li');
    li.textContent = `${r.label}: ${r.value}`;
    list.appendChild(li);
  }
  // The shadow root is closed, so the host's dataset is the only externally
  // observable state (used by the e2e fixtures).
  setDim(root, true);
  const host = root.host as HTMLElement;
  host.dataset.kind = 'advisory';
  host.dataset.verdict = verdict;
  apply('ui-shown');
}

/** Failure surface: without this a broken capture looks identical to "nothing to report". */
function showNotice(message: string): void {
  const root = overlay();
  if (!root) return;
  noticeMode = true;
  const card = root.querySelector('.card') as HTMLElement;
  card.classList.remove('block', 'review');
  if (settings.reduceMotion) card.classList.add('no-motion');
  (root.querySelector('#title') as HTMLElement).textContent = 'Analysis unavailable';
  (root.querySelector('#sub') as HTMLElement).textContent = message;
  (root.querySelector('details') as HTMLElement).hidden = true;
  (root.querySelector('#fine') as HTMLElement).hidden = true;
  (root.querySelector('#slop') as HTMLElement).hidden = true;
  (root.querySelector('#show') as HTMLElement).textContent = 'Dismiss';
  setDim(root, true);
  const host = root.host as HTMLElement;
  host.dataset.kind = 'notice';
  delete host.dataset.verdict;
  apply('ui-shown');
}

function recordFeedback(kind: string): void {
  chrome.storage.local.get(['feedback'], (data: any) => {
    const feedback = Array.isArray(data.feedback) ? data.feedback : [];
    feedback.push({ kind, videoId: currentVideoId, ts: Date.now() });
    chrome.storage.local.set({ feedback });
  });
}

// ---- capture -----------------------------------------------------------------

const sourceCache = new WeakMap<HTMLMediaElement, MediaElementAudioSourceNode>();
let sharedCtx: AudioContext | null = null;

function audioContext(): AudioContext {
  if (!sharedCtx) sharedCtx = new AudioContext();
  return sharedCtx;
}

type AudioCapture = { ok: true; samples: Float32Array; sampleRate: number } | { ok: false; reason: string };

/** Sample the tab's audio through an AnalyserNode (no ScriptProcessor). */
async function captureAudio(video: HTMLMediaElement): Promise<AudioCapture> {
  if (video.muted || video.volume === 0) {
    // A muted element feeds the source node silence, so every audio feature would
    // read as "no speech" rather than "could not listen".
    return { ok: false, reason: 'The video is muted — unmute it and analyze again.' };
  }
  let source: MediaElementAudioSourceNode | undefined;
  let analyser: AnalyserNode | undefined;
  try {
    const ctx = audioContext();
    if (ctx.state === 'suspended') await ctx.resume();
    if (ctx.state !== 'running') {
      return { ok: false, reason: 'The browser blocked audio until you interact with the page.' };
    }
    source = sourceCache.get(video);
    if (!source) {
      source = ctx.createMediaElementSource(video);
      sourceCache.set(video, source);
      // Once the element is routed through WebAudio its sound only reaches the
      // speakers through the graph, so a suspended context would mute the video
      // silently. Resume on every play.
      video.addEventListener('play', () => void audioContext().resume().catch(() => {}));
    }
    // Route through the analyser for the capture window. An AnalyserNode on a side
    // branch that never reaches the destination is not guaranteed to be pulled.
    analyser = ctx.createAnalyser();
    const an = analyser;
    an.fftSize = 2048;
    source.disconnect();
    source.connect(an);
    an.connect(ctx.destination);
    const buf = new Float32Array(an.fftSize);
    const chunks: Float32Array[] = [];
    const start = performance.now();
    while (performance.now() - start < ANALYSIS_MS && !adPlaying) {
      an.getFloatTimeDomainData(buf);
      chunks.push(new Float32Array(buf));
      await new Promise((r) => setTimeout(r, 40));
    }
    if (!chunks.length) return { ok: false, reason: 'No audio was captured from this video.' };
    const out = new Float32Array(chunks.length * an.fftSize);
    chunks.forEach((c, i) => out.set(c, i * an.fftSize));
    return { ok: true, samples: out, sampleRate: ctx.sampleRate };
  } catch (err) {
    return { ok: false, reason: `Audio capture failed: ${(err as Error).message}` };
  } finally {
    // Restore the direct path or the video goes permanently silent.
    try {
      if (source) {
        source.disconnect();
        analyser?.disconnect();
        source.connect(audioContext().destination);
      }
    } catch {
      /* element removed mid-capture */
    }
  }
}

/** YouTube keeps several <video> elements around; pick the one actually playing. */
function activeVideo(): HTMLVideoElement | null {
  const videos = Array.from(document.querySelectorAll('video'));
  const index = pickActiveVideo(
    videos.map((v) => {
      const rect = v.getBoundingClientRect();
      return {
        readyState: v.readyState,
        paused: v.paused,
        ended: v.ended,
        currentTime: v.currentTime,
        width: rect.width,
        height: rect.height,
      };
    }),
  );
  return index < 0 ? null : videos[index];
}

async function sampleFrames(video: HTMLVideoElement): Promise<ImageData[]> {
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 36;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const frames: ImageData[] = [];
  if (!ctx) return frames;
  const start = performance.now();
  // Yield between frames: a tight loop freezes the page *and* samples at an
  // unbounded rate, which inflates cutsPerMinute.
  while (performance.now() - start < ANALYSIS_MS && !adPlaying) {
    if (video.readyState >= 2) {
      try {
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        frames.push(ctx.getImageData(0, 0, canvas.width, canvas.height));
      } catch (err) {
        // A cross-origin <video> taints the canvas and getImageData throws
        // SecurityError. Visual features are then unavailable, but audio/text can
        // still produce a verdict — so keep what we have instead of failing the
        // whole analysis.
        console.warn('[slop-filter] frame sampling unavailable; scoring without visual features', err);
        break;
      }
    }
    await new Promise((r) => setTimeout(r, FRAME_MS));
  }
  return frames;
}

function collectCaptions(): string {
  return Array.from(document.querySelectorAll('.ytp-caption-segment, .caption-window'))
    .map((el) => (el as HTMLElement).innerText)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

interface CaptionTrack {
  baseUrl?: string;
  kind?: string;
  languageCode?: string;
}

/**
 * Caption tracks from the page's own `ytInitialPlayerResponse` inline script.
 * A content script cannot read page JS globals (isolated world), but it can read
 * the text of the <script> that carries the JSON blob.
 */
function captionTracks(): CaptionTrack[] {
  const script = Array.from(document.scripts)
    .map((s) => s.textContent ?? '')
    .find((t) => t.includes('"captionTracks"'));
  if (!script) return [];
  const at = script.indexOf('"captionTracks":[');
  if (at < 0) return [];
  const start = at + '"captionTracks":'.length;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < script.length; i++) {
    const ch = script[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '[') depth++;
    else if (ch === ']' && --depth === 0) {
      try {
        return JSON.parse(script.slice(start, i + 1)) as CaptionTrack[];
      } catch {
        return [];
      }
    }
  }
  return [];
}

interface InnertubeInfo {
  key?: string;
  clientVersion?: string;
  visitorData?: string;
  params?: string;
}

function decodeEscapes(value: string): string {
  return value.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

/** The params are opaque protobuf, sometimes percent-encoded; both forms are seen. */
function decodeParams(value: string): string {
  const unescaped = decodeEscapes(value);
  try {
    return unescaped.includes('%') ? decodeURIComponent(unescaped) : unescaped;
  } catch {
    return unescaped;
  }
}

/**
 * The InnerTube key, client version and transcript params the page itself built.
 * Reading them beats constructing them: YouTube changes both, and a content script
 * cannot read page JS globals (isolated world) but can read the text of the inline
 * <script> that carries them.
 */
function innertubeInfo(): InnertubeInfo {
  const scripts = Array.from(document.scripts).map((s) => s.textContent ?? '');
  const blob = scripts.find((t) => t.includes('"INNERTUBE_API_KEY"'));
  const params = scripts
    .map((t) => t.match(/"getTranscriptEndpoint":\{[^}]*?"params":"([^"]+)"/)?.[1])
    .find((v): v is string => Boolean(v));
  return {
    key: blob?.match(/"INNERTUBE_API_KEY":"([^"]+)"/)?.[1],
    clientVersion: blob?.match(/"INNERTUBE_CLIENT_VERSION":"([^"]+)"/)?.[1],
    visitorData: blob?.match(/"VISITOR_DATA":"([^"]+)"/)?.[1],
    params: params ? decodeParams(params) : undefined,
  };
}

/**
 * The request the page's own "Show transcript" button makes. The timedtext URL in
 * the player response now answers 200 with an empty body (proof-of-origin wall), so
 * replaying this — with the params copied from the page — is what actually yields a
 * transcript.
 */
async function fetchTranscriptViaApi(info: InnertubeInfo): Promise<string> {
  if (!info.key || !info.params) return '';
  const res = await fetch(`https://www.youtube.com/youtubei/v1/get_transcript?key=${info.key}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      // InnerTube rejects a context whose version headers disagree with the body.
      'X-Youtube-Client-Name': '1',
      'X-Youtube-Client-Version': info.clientVersion ?? '2.0',
    },
    body: JSON.stringify({
      context: {
        client: {
          clientName: 'WEB',
          clientVersion: info.clientVersion ?? '2.0',
          visitorData: info.visitorData,
        },
      },
      params: info.params,
    }),
  });
  if (!res.ok) {
    // YouTube explains itself in the body; without it a 400 is undebuggable.
    const detail = await res.text().catch(() => '');
    console.warn(
      `[slop-filter] transcript endpoint ${res.status}${detail ? `: ${detail.slice(0, 300)}` : ''};` +
        ` trying the caption track (params ${info.params.length}b, key ${Boolean(info.key)},` +
        ` visitor ${Boolean(info.visitorData)}, client ${info.clientVersion ?? 'fallback'})`,
    );
    return '';
  }
  const raw = await res.text();
  if (!raw) return '';
  return joinTranscript(collectTranscriptSegments(JSON.parse(raw)));
}

/** Both the current (`yt-…`) and older (`ytd-…`) transcript row elements exist. */
function transcriptSegments(): Element[] {
  return Array.from(
    document.querySelectorAll('ytd-transcript-segment-renderer, yt-transcript-segment-renderer'),
  );
}

function segmentText(el: Element): string {
  const text =
    el.querySelector('.segment-text')?.textContent ??
    el.querySelector('.yt-core-attributed-string')?.textContent ??
    el.textContent ??
    '';
  // The row carries its own timestamp ("0:12 and then we go").
  return text.replace(/^\s*\d+:\d+(?::\d+)?\s*/, '').trim();
}

/** The panel container, whatever this build calls it — the open one, not a hidden stub. */
function transcriptPanel(): Element | null {
  const panels = Array.from(
    document.querySelectorAll('[target-id*="transcript" i], [id*="transcript" i]'),
  );
  const open = panels.find(
    (el) =>
      el.getAttribute('visibility') !== 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN' &&
      (el as HTMLElement).offsetParent !== null,
  );
  return open ?? panels[0] ?? null;
}

/**
 * Every element under `root`, descending into shadow roots. YouTube's own custom
 * elements are encapsulated, so a plain querySelectorAll can miss the panel body.
 */
function* deepElements(root: ParentNode): Generator<Element> {
  for (const el of root.querySelectorAll('*')) {
    yield el;
    if (el.shadowRoot) yield* deepElements(el.shadowRoot);
    if (el.tagName === 'IFRAME') {
      // The modern transcript view can be its own same-origin document.
      try {
        const inner = (el as HTMLIFrameElement).contentDocument;
        if (inner?.documentElement) yield* deepElements(inner);
      } catch {
        // cross-origin frame: nothing to read from here
      }
    }
  }
}

/**
 * Timestamped rows. Element names, container nesting and shadow boundaries all
 * change between YouTube builds; the "12:34 some words" shape does not.
 */
function timestampedRows(root: ParentNode): Element[] {
  const stamp = /^\s*\d{1,2}:\d{2}(?::\d{2})?/;
  const hits = Array.from(deepElements(root)).filter((el) => {
    if (el.closest('#movie_player')) return false;
    const text = el.textContent ?? '';
    // "0:12 words", but also "0:12words" when the stamp and the text are sibling
    // elements with no whitespace between them.
    if (!stamp.test(text) || text.replace(stamp, '').trim().length === 0) return false;
    // Only rendered rows. A previous video's panel can still be in the DOM after
    // an SPA navigation, and reading that would score the wrong video.
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  });
  // Keep the innermost matches only, so a wrapper that contains every row is not
  // counted as a row itself.
  return hits.filter((el) => !hits.some((other) => other !== el && el.contains(other)));
}

/** Text of the transcript panel as the page rendered it, if it is open. */
function transcriptPanelText(): string {
  const named = transcriptSegments();
  if (named.length) return joinTranscript(named.map(segmentText));

  const panel = transcriptPanel();
  const inPanel = panel ? timestampedRows(panel) : [];
  if (inPanel.length >= 3) return joinTranscript(inPanel.map(segmentText));

  // Some builds render the rows in a sibling of the element we matched, so scan
  // the document before giving up.
  const anywhere = timestampedRows(document);
  if (anywhere.length >= 3) return joinTranscript(anywhere.map(segmentText));

  return '';
}

/**
 * Open the page's own transcript panel and read it. The endpoint that feeds this
 * panel answers our replay with FAILED_PRECONDITION — it wants a session the page
 * has and an extension cannot mint — so the rendered panel is the way in. Same
 * bytes the panel received, no request of ours.
 */
async function openTranscriptPanel(): Promise<string> {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const finder = () =>
    Array.from(document.querySelectorAll<HTMLElement>('button, tp-yt-paper-button, ytd-button-renderer')).find((el) =>
      /show transcript|^transcript$/i.test((el.innerText ?? '').trim()),
    );

  let opener = finder();
  if (!opener) {
    // The description is collapsed by default; the button only exists once it expands.
    document
      .querySelector<HTMLElement>('#expand, tp-yt-paper-button#expand, ytd-text-inline-expander #expand')
      ?.click();
    await sleep(400);
    opener = finder();
  }
  opener?.click();

  let text = '';
  for (let i = 0; i < 25 && !text; i++) {
    await sleep(120);
    text = transcriptPanelText();
  }

  // Long transcripts are virtualised: only the rows in view are in the DOM. Scroll
  // to the bottom a bounded number of times and keep whatever loads.
  if (text && text.length < MIN_TEXT_CHARS) {
    const panel = transcriptPanel() ?? document.body;
    const scroller =
      (panel.querySelector('#segments-container')?.parentElement as HTMLElement | null) ??
      (panel as HTMLElement);
    for (let i = 0; i < 10 && text.length < MIN_TEXT_CHARS; i++) {
      const before = text.length;
      scroller.scrollTop = scroller.scrollHeight;
      await sleep(250);
      text = transcriptPanelText();
      if (text.length === before) break;
    }
  }

  console.info(
    `[slop-filter] transcript panel: ${timestampedRows(document).length} rows, ${text.length} chars`,
  );
  if (!text) {
    const panel = transcriptPanel();
    // On failure, dump enough of the DOM to say why: node count, how many
    // timestamped rows exist anywhere, and the head of the panel's markup.
    const rows = timestampedRows(document).length;
    console.warn(
      panel
        ? `[slop-filter] transcript panel <${panel.tagName.toLowerCase()}> ` +
            `(${panel.querySelectorAll('*').length} nodes, ${rows} timestamped rows on the page);` +
            ` head: ${panel.outerHTML.replace(/\s+/g, ' ').slice(0, 300)}`
        : '[slop-filter] no transcript panel in the DOM after clicking; falling back',
    );
  }
  return text;
}

/**
 * Full spoken text of the video. Same-origin requests to YouTube only, on the page
 * the user is already watching; nothing is sent anywhere else.
 */
async function fetchTranscript(): Promise<{
  text: string;
  source: 'panel' | 'api' | 'track' | 'captions' | 'none';
}> {
  // Already open (or opened by a previous analysis): free, no request, no click.
  const open = transcriptPanelText();
  if (open.length >= MIN_TEXT_CHARS) return { text: open, source: 'panel' };

  try {
    const viaApi = await fetchTranscriptViaApi(innertubeInfo());
    if (viaApi.length >= MIN_TEXT_CHARS) return { text: viaApi, source: 'api' };
    if (viaApi) console.warn(`[slop-filter] transcript endpoint returned ${viaApi.length} chars`);
  } catch (err) {
    console.warn('[slop-filter] transcript endpoint failed; trying the caption track', err);
  }

  const fromPanel = await openTranscriptPanel();
  if (fromPanel.length >= MIN_TEXT_CHARS) return { text: fromPanel, source: 'panel' };
  // Keep the best short text rather than discarding it: a partial transcript still
  // beats the two on-screen caption lines it would otherwise fall back to.
  let best: { text: string; source: 'panel' | 'api' | 'track' | 'captions' | 'none' } =
    fromPanel.length > 0 ? { text: fromPanel, source: 'panel' } : { text: '', source: 'none' };

  const tracks = captionTracks();
  // Prefer a human-written track; `kind: 'asr'` is auto-generated.
  const track = tracks.find((t) => t.baseUrl && t.kind !== 'asr') ?? tracks.find((t) => t.baseUrl);
  const baseUrl = track?.baseUrl?.replace(/([?&])fmt=[^&]*/g, '$1').replace(/[?&]$/, '');
  if (baseUrl) {
    try {
      const url = `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}fmt=json3`;
      const res = await fetch(url, { credentials: 'same-origin' });
      // A 200 with an empty body is the failure actually seen in the wild, and it
      // used to surface as a bare "Unexpected end of JSON input".
      const raw = res.ok ? await res.text() : '';
      if (!raw) {
        console.warn(`[slop-filter] caption track empty (${res.status}); using on-screen captions`);
      } else {
        const data = JSON.parse(raw) as { events?: { segs?: { utf8?: string }[] }[] };
        const text = joinTranscript((data.events ?? []).flatMap((e) => (e.segs ?? []).map((seg) => seg.utf8 ?? '')));
        if (text.length >= MIN_TEXT_CHARS) return { text, source: 'track' };
        if (text.length > best.text.length) best = { text, source: 'track' };
        console.warn(`[slop-filter] caption track returned ${text.length} chars; using on-screen captions`);
      }
    } catch (err) {
      console.warn('[slop-filter] caption track failed; using on-screen captions', err);
    }
  }

  const onScreen = collectCaptions();
  if (onScreen.length > best.text.length) best = { text: onScreen, source: 'captions' };
  return best;
}

/** Visible title (plan §7.1: text features read the DOM title *and* captions). */
function pageTitle(): string {
  const el = document.querySelector('h1.ytd-watch-metadata, #title h1, h1.title') as HTMLElement | null;
  return (el?.innerText ?? document.title.replace(/\s*-\s*YouTube\s*$/, '')).replace(/\s+/g, ' ').trim();
}

async function analyzeNow(): Promise<void> {
  if (analyzing || !currentVideoId) return;
  if (adPlaying) return;
  analyzing = true;
  let analysisId = currentVideoId;
  try {
    const video = activeVideo();
    if (!video) return;
    // Videos can be 6 s away from the id we started on; scoring B's features
    // under C's id would show the wrong verdict.
    analysisId = currentVideoId;
    apply('scoring-start');
    // Audio, frames and the transcript are independent; run them concurrently.
    const [audio, frames, transcript] = await Promise.all([
      captureAudio(video),
      sampleFrames(video),
      fetchTranscript(),
    ]);
    const captionText = [pageTitle(), transcript.text].filter(Boolean).join('\n');
    // Duration, not the 8 s window: a rate of speech only means something over
    // the whole video.
    const duration = Number.isFinite(video.duration) ? video.duration : undefined;

    let features: FeatureResult = {};
    if (audio.ok) {
      features.audio = await extractAudioFeatures({ data: audio.samples, sampleRate: audio.sampleRate });
      // Failure surface (plan §11): an all-zero peak means the media element is
      // cross-origin tainted, which looks identical to "no speech" downstream.
      let peak = 0;
      for (let i = 0; i < audio.samples.length; i += 32) peak = Math.max(peak, Math.abs(audio.samples[i]));
      console.info(
        `[slop-filter] audio peak ${peak.toFixed(4)} · speech ${(features.audio.nSpeechSeconds ?? 0).toFixed(2)}s` +
          ` · dyn ${(features.audio.loudnessRangeDb ?? 0).toFixed(1)}dB` +
          ` (voiced ${(features.audio.voicedLoudnessRangeDb ?? 0).toFixed(1)}dB)` +
          ` · ${audio.samples.length} samples @ ${audio.sampleRate}Hz`,
      );
    }
    if (frames.length) {
      const analyzer = new VisualAnalyzer(FRAME_RATE);
      for (const f of frames) analyzer.analyzeFrame(f as any);
      features.visual = analyzer.getResult();
    }
    if (captionText.length >= MIN_TEXT_CHARS) {
      features.text = await extractTextFeatures(captionText, duration);
    }

    if (analysisId !== currentVideoId) return;

    // Why a proxy fired: Hsub=1 with no text means the static-frame term alone
    // carried it, which is what a fixed-camera human video looks like too.
    console.info(
      `[slop-filter] inputs text ${captionText.length}ch (${transcript.source})` +
        ` · words ${features.text?.wordCount ?? 'n/a'} ${(features.text?.wordsPerMinute ?? NaN).toFixed(0)}/min` +
        ` · dur ${duration?.toFixed(0) ?? 'n/a'}s` +
        ` · static ${(features.visual?.staticFrameRatio ?? NaN).toFixed(2)}` +
        ` · cuts ${(features.visual?.cutsPerMinute ?? NaN).toFixed(1)}/min` +
        ` · entropy ${(features.text?.tokenEntropy ?? NaN).toFixed(2)}`,
    );

    if (!features.audio && !features.visual && !features.text) {
      showNotice(audio.ok ? 'There was not enough signal to analyze this video.' : audio.reason);
      return;
    }

    const reply: VerdictReply | undefined = await send({ type: 'scoreVideo', videoId: analysisId, url: location.href, features });
    if (!reply) {
      showNotice('The analyzer did not respond. Reload the page and try again.');
      console.warn('[slop-filter] no verdict; see the extension service worker console');
      return;
    }
    apply('scoring-done');
    console.info(
      `[slop-filter] verdict ${reply.verdict} srs=${reply.srs ?? 'n/a'} S=${reply.subScores?.S ?? 'n/a'} ` +
        `Hatt=${reply.subScores?.Hatt ?? 'n/a'} Hsub=${reply.subScores?.Hsub ?? 'n/a'}`,
    );
    if (reply.verdict === 'BLOCK' || reply.verdict === 'REVIEW') {
      showOverlay(reply.verdict, reply.srs, reply.reasons ?? []);
    } else {
      apply('dismissed');
    }
    if (settings.annotation && reply.verdict === 'BLOCK') promptAnnotation();
  } catch (err) {
    console.warn('[slop-filter] analysis failed', err);
    showNotice(`Analysis failed: ${(err as Error).message}`);
  } finally {
    analyzing = false;
    // A navigation during the capture window leaves the new video unscored;
    // onNavigate's attempt bailed on the `analyzing` guard.
    if (started && currentVideoId !== analysisId) setTimeout(() => void analyzeNow(), 0);
  }
}

// ---- annotation ---------------------------------------------------------------

function promptAnnotation(): void {
  const note = window.prompt('Annotation (optional): what did you notice?');
  if (note == null) return;
  chrome.storage.local.get(['annotations'], (data: any) => {
    const annotations = Array.isArray(data.annotations) ? data.annotations : [];
    annotations.push({ videoId: currentVideoId, note, ts: Date.now(), rubric: {} });
    chrome.storage.local.set({ annotations });
  });
}

// ---- lifecycle ----------------------------------------------------------------

let adObserver: MutationObserver | null = null;

function observeAds(): void {
  const player = document.querySelector('#movie_player, .html5-video-player');
  if (!player) return;
  const update = () => (adPlaying = player.classList.contains('ad-showing'));
  update();
  // YouTube reuses #movie_player across SPA navigations, so a fresh observer per
  // navigation would pile up on the same node.
  adObserver?.disconnect();
  adObserver = new MutationObserver(update);
  adObserver.observe(player, { attributes: true, attributeFilter: ['class'] });
}

function onNavigate(): void {
  const id = videoIdOf(location.href);
  if (!id || id === currentVideoId) return;
  currentVideoId = id;
  dismiss();
  observeAds();
  if (!settings.enabled) return;
  // Analysis starts on the video's first `playing` event, not on a timer: the
  // element is still the previous video at navigation time, and a paused/blocked
  // video would capture silence. onPlaying() finishes the job.
}

function isPlaying(video: HTMLVideoElement | null): video is HTMLVideoElement {
  return !!video && !video.paused && !video.ended && video.readyState >= 2;
}

function onPlaying(): void {
  if (!settings.enabled || !settings.consent) return;
  const id = videoIdOf(location.href);
  if (!id) return;
  if (id !== currentVideoId) onNavigate();
  if (!currentVideoId) return;
  // Every `playing` event starts a fresh capture: nothing is remembered, so a
  // pause/resume (or a second visit) re-analyzes rather than replaying a verdict.
  void analyzeNow();
}

let started = false;

function init(): void {
  if (started) return;
  if (location.hostname !== 'www.youtube.com') return;
  started = true;
  document.addEventListener('yt-navigate-finish', onNavigate, { passive: true });
  // Media events do not bubble, so listen in the capture phase.
  document.addEventListener('playing', onPlaying, true);
  chrome.runtime.onMessage.addListener((message: any) => {
    if (message?.type === 'analyzeNow') void analyzeNow();
    if (message?.type === 'dismiss') dismiss();
  });
  setInterval(() => {
    const id = videoIdOf(location.href);
    if (id && id !== currentVideoId) onNavigate();
  }, 2000);
  onNavigate();
  // An autoplaying page can reach `playing` before this script runs, leaving no
  // further event to wait for.
  if (isPlaying(activeVideo())) onPlaying();
}

loadSettings().then((s) => {
  settings = s;
  if (settings.enabled && settings.consent) {
    init();
    wasEnabled = true;
  }
  chrome.storage.onChanged.addListener((changes: any, area: string) => {
    if (area !== 'local') return;
    settings = { ...settings, ...Object.fromEntries(Object.entries(changes).map(([k, v]: any) => [k, v.newValue])) };
    const on = settings.enabled && settings.consent;
    if (on) init();
    // Enabling while already on a watch page should analyze now, not on the next navigation.
    if (on && !wasEnabled) {
      wasEnabled = true;
      if (currentVideoId) void analyzeNow();
    }
    if (!on) wasEnabled = false;
  });
});

