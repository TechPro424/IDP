// Sub-score types, fusion, verdict logic.
// Each sub-score in [0, 1] or `undefined` (missing modality).
import { DEFAULT_MODEL, applyModel, type FusionModel } from './model.js';

export type { FusionModel } from './model.js';
export { DEFAULT_MODEL } from './model.js';

export interface SubScores {
  S?: number;       // synthetic-narration likelihood
  Hatt?: number;    // attention-fragmentation proxy
  Hsub?: number;    // substance-deficit proxy
}

export interface Thresholds {
  tauS: number;
  tauH: number;
  /** Half-width of the REVIEW gray band around each threshold. */
  grayBand: number;
}

// grayBand 0: S is an uncalibrated heuristic, so "within 0.1 of the line" was
// flagging known-human videos (S 0.56) with an overlay. Only scores at or over
// tau act; raise the band from the options page once the scores are calibrated.
export const DEFAULT_THRESHOLDS: Thresholds = { tauS: 0.6, tauH: 0.6, grayBand: 0 };

// Plan §3: "no detectable speech -> S missing -> never BLOCK; at most REVIEW".
// Two behaviours are reachable: advisory REVIEW (suspend) or stay quiet (treat_safe).
export const MISSING_MODALITY_POLICY = {
  SUSPEND: 'suspend',
  TREAT_SAFE: 'treat_safe',
} as const;
export type MissingModalityPolicy = (typeof MISSING_MODALITY_POLICY)[keyof typeof MISSING_MODALITY_POLICY];

export enum Verdict {
  ALLOW = 'ALLOW',
  REVIEW = 'REVIEW',
  BLOCK = 'BLOCK',
}

export interface ScoreResult {
  H?: number;
  SRS?: number;
  verdict: Verdict;
}

// Weighted-max blend: the stronger dimension carries (a wall of narration over a
// slide deck is harm even if one proxy reads mild), the weaker still counts.
// Pure mean halved real evidence — Hsub 0.98 averaged down to H 0.63.
// 0.65/0.35 keeps both dimensions in play; H always lies in [mean, max].
export const MAX_WEIGHT = 0.65;

export function computeH(s: SubScores): number | undefined {
  if (s.Hatt == null || s.Hsub == null) return undefined;
  const max = Math.max(s.Hatt, s.Hsub);
  const mean = (s.Hatt + s.Hsub) / 2;
  return MAX_WEIGHT * max + (1 - MAX_WEIGHT) * mean;
}

/** Weakest link. Drives the decision margin, so it stays the conservative one. */
export function computeSRS(s: SubScores): number | undefined {
  const H = computeH(s);
  if (s.S == null || H == null) return undefined;
  return Math.min(s.S, H);
}

/**
 * The number shown to the user. `min(S, H)` reported the weakest link, so a
 * video with rock-solid attention evidence still displayed its S floor (60%).
 * Synthetic narration is the gating criterion (plan §3.1), hence the S weight.
 */
export const S_WEIGHT = 0.7;
export function confidence(s: SubScores): number | undefined {
  const H = computeH(s);
  if (s.S == null || H == null) return undefined;
  const v = S_WEIGHT * s.S + (1 - S_WEIGHT) * H;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

// ---- Fusion ablations -------------------------------------------------------
export function fuseAnd(s: SubScores): number | undefined { return computeSRS(s); }
export function fuseMin(s: SubScores): number | undefined { return computeSRS(s); }
export function fuseProduct(s: SubScores): number | undefined {
  const H = computeH(s);
  if (s.S == null || H == null) return undefined;
  return s.S * H;
}
export function fuseNoisyAnd(s: SubScores): number | undefined {
  const H = computeH(s);
  if (s.S == null || H == null) return undefined;
  return Math.max(0, Math.min(1, (s.S + H) / 2 - 0.1));
}
export function makeLogisticFusion(model: FusionModel = DEFAULT_MODEL) {
  return (s: SubScores): number | undefined => {
    const H = computeH(s);
    if (s.S == null || H == null) return undefined;
    return applyModel(model, s.S, H);
  };
}
export const fuseLogistic = makeLogisticFusion();

export type Fusion = (s: SubScores) => number | undefined;

export function decide(
  s: SubScores,
  thresholds: Thresholds = DEFAULT_THRESHOLDS,
  policy: MissingModalityPolicy = MISSING_MODALITY_POLICY.SUSPEND,
  fusion: Fusion = fuseAnd,
): ScoreResult {
  const { tauS, tauH, grayBand } = thresholds;
  const h = computeH(s);
  // Margin for the gray band, not the displayed number.
  const margin = fusion(s);
  const srs = confidence(s) ?? margin;

  if (s.S == null) {
    return {
      H: h,
      SRS: undefined,
      verdict: policy === MISSING_MODALITY_POLICY.TREAT_SAFE ? Verdict.ALLOW : Verdict.REVIEW,
    };
  }
  if (h == null) {
    return { H: undefined, SRS: undefined, verdict: Verdict.REVIEW };
  }
  // Plan §3.2 BLOCK rule first: both sub-scores at or over their threshold.
  if (s.S >= tauS && h >= tauH) return { H: h, SRS: srs, verdict: Verdict.BLOCK };
  // Plan §3.2 puts the gray band on SRS, and only below the line. Applying it
  // per-dimension (and symmetrically) either raised the block line to tau + band
  // or flagged one strong dimension as REVIEW on its own.
  const near = (v: number, tau: number) => v < tau && v >= tau - grayBand;
  if (margin != null && near(margin, tauS)) {
    return { H: h, SRS: srs, verdict: Verdict.REVIEW };
  }
  return { H: h, SRS: srs, verdict: Verdict.ALLOW };
}

/** Per-dimension explanations for the overlay "Why?" panel. */
/**
 * Both sub-scores clear their thresholds, ignoring the gray band. Used to let an
 * authoritative seeded BLOCK resolve a verdict the local scores already support.
 */
export function passesBlockThresholds(s: SubScores, t: Thresholds = DEFAULT_THRESHOLDS): boolean {
  const h = computeH(s);
  return s.S != null && h != null && s.S >= t.tauS && h >= t.tauH;
}

export function explain(s: SubScores): { label: string; value: string }[] {
  const rows: { label: string; value: string }[] = [];
  rows.push({
    label: 'Synthetic narration',
    value: s.S == null ? 'No speech detected' : s.S >= 0.6 ? 'Likely synthetic' : 'Appears human',
  });
  if (s.Hatt != null) {
    rows.push({ label: 'Attention fragmentation', value: s.Hatt >= 0.6 ? 'High (rapid pacing)' : 'Normal pacing' });
  }
  if (s.Hsub != null) {
    rows.push({ label: 'Substance deficit', value: s.Hsub >= 0.6 ? 'Low substance' : 'Appears substantive' });
  }
  return rows;
}
