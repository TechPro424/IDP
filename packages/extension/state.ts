// Pure state-machine pieces of the content script (plan §7.2), kept separate so
// they can be unit-tested in Node — the content script itself is a classic
// script with no exports and needs a browser to run.

export type Phase = 'IDLE' | 'OBSERVED' | 'SCORING' | 'VERDICT' | 'UI';

/** Order: IDLE → OBSERVED → SCORING → VERDICT → UI. */
export type AnalyseEvent =
  | 'video-observed'
  | 'scoring-start'
  | 'scoring-done'
  | 'ui-shown'
  | 'dismissed';

/**
 * Advance the analysis phase. The event ordering is the plan's; an event that
 * would move backwards is ignored, which is what keeps a second navigation from
 * clobbering an in-flight analysis.
 */
export function nextPhase(current: Phase, event: AnalyseEvent): Phase {
  switch (event) {
    case 'video-observed':
      // A new video arriving mid-analysis must not be swallowed.
      return current === 'SCORING' ? 'SCORING' : 'OBSERVED';
    case 'scoring-start':
      return 'SCORING';
    case 'scoring-done':
      return 'VERDICT';
    case 'ui-shown':
      return 'UI';
    case 'dismissed':
      return 'OBSERVED';
  }
}

// ---- active video -------------------------------------------------------------

/** Structural subset of HTMLVideoElement so this runs (and is testable) headless. */
export interface VideoLike {
  readyState: number;
  paused: boolean;
  ended: boolean;
  currentTime: number;
  width: number;
  height: number;
  /** index into the original list, kept so callers can map back. */
  index?: number;
}

/**
 * Pick the video actually playing (plan §7.2: never analyse a preloaded
 * neighbour from the Shorts feed). Playing beats merely-loaded; among equals the
 * largest visible frame wins.
 */
export function pickActiveVideo(videos: VideoLike[]): number {
  const usable = videos
    .map((v, index) => ({ ...v, index }))
    .filter((v) => v.readyState >= 2 && v.width > 0 && v.height > 0);
  if (!usable.length) return -1;
  const playing = usable.filter((v) => !v.paused && !v.ended);
  const pool = playing.length ? playing : usable;
  return pool.reduce((best, v) => (v.width * v.height > best.width * best.height ? v : best), pool[0]).index!;
}

// ---- retroactive verdicts -----------------------------------------------------

