// Text feature extraction utilities. Browser-safe: uses the platform
// CompressionStream instead of node:zlib.
import { variance } from './audio.js';

export interface TextFeatures {
  tokenEntropy?: number;
  typeTokenRatio?: number;
  repeatedNgramRatio?: number;
  gzipRatio?: number;
  sentenceLengthVariance?: number;
  /** Present only when a duration was supplied: the transcript's words/min. */
  wordCount?: number;
  wordsPerMinute?: number;
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

async function gzipRatio(text: string): Promise<number> {
  try {
    const bytes = new TextEncoder().encode(text);
    if (!bytes.length) return 0;
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
    const buf = await new Response(stream).arrayBuffer();
    return buf.byteLength / bytes.byteLength;
  } catch {
    return 0;
  }
}

// ponytail: every shape metric here drifts with length -- TTR falls as text grows and
// gzip compresses better -- so a 20 min video would read "less substantive" than a 1 min
// Short for the same prose. Ratios therefore come from a fixed-size sample; only the rate
// (words/min against video.duration) uses the whole transcript.
const SHAPE_SAMPLE_CHARS = 4000;

export async function extractTextFeatures(text: string, durationSeconds?: number): Promise<TextFeatures> {
  const all = tokenize(text);
  if (all.length === 0) return {};
  const sampleText = text.slice(0, SHAPE_SAMPLE_CHARS);
  const tokens = tokenize(sampleText);
  if (tokens.length === 0) return {};
  const totalTokens = tokens.length;
  const typeTokenRatio = new Set(tokens).size / totalTokens;

  const freq = new Map<string, number>();
  for (const t of tokens) freq.set(t, (freq.get(t) ?? 0) + 1);
  let entropy = 0;
  for (const c of freq.values()) {
    const p = c / totalTokens;
    entropy -= p * Math.log2(p);
  }

  const ngramSize = 3;
  const ngrams: string[] = [];
  for (let i = 0; i <= tokens.length - ngramSize; i++) {
    ngrams.push(tokens.slice(i, i + ngramSize).join(' '));
  }
  const ngramFreq = new Map<string, number>();
  for (const g of ngrams) ngramFreq.set(g, (ngramFreq.get(g) ?? 0) + 1);
  const repeated = Array.from(ngramFreq.values()).filter((c) => c > 1).length;
  const repeatedNgramRatio = ngrams.length > 0 ? repeated / ngrams.length : 0;

  const sentences = sampleText
    .split(/[.!?]+/)
    .map((s) => tokenize(s).length)
    .filter((n) => n > 0);

  // Duration turns a transcript into a rate. 400 wpm is a wall of words no
  // human sustains, and a rate cannot be read off an 8 s window.
  const wordsPerMinute =
    durationSeconds != null && Number.isFinite(durationSeconds) && durationSeconds > 0
      ? all.length / (durationSeconds / 60)
      : undefined;

  return {
    tokenEntropy: entropy,
    typeTokenRatio,
    repeatedNgramRatio,
    gzipRatio: await gzipRatio(sampleText),
    sentenceLengthVariance: variance(sentences),
    ...(wordsPerMinute !== undefined ? { wordCount: all.length, wordsPerMinute } : {}),
  };
}
