// Pulling spoken text out of YouTube's InnerTube response shapes.
//
// The response is a deeply nested, version-dependent tree, so nothing here pins a
// path: we walk it and keep whatever looks like a transcript segment. Two shapes
// exist in the wild — the modern `transcriptSegmentRenderer` and the older
// `transcriptCueRenderer` — and both are matched.

function textOf(snippet: unknown): string {
  const s = snippet as { runs?: { text?: string }[]; simpleText?: string } | undefined;
  if (!s) return '';
  if (Array.isArray(s.runs)) return s.runs.map((r) => r.text ?? '').join('');
  return s.simpleText ?? '';
}

export function collectTranscriptSegments(node: unknown, out: string[] = []): string[] {
  if (!node || typeof node !== 'object') return out;
  const record = node as Record<string, unknown>;

  const segment = record.transcriptSegmentRenderer as { snippet?: unknown } | undefined;
  if (segment) {
    const text = textOf(segment.snippet);
    if (text) out.push(text);
  }
  const cue = record.transcriptCueRenderer as { cue?: unknown } | undefined;
  if (cue) {
    const text = textOf(cue.cue);
    if (text) out.push(text);
  }

  for (const value of Object.values(record)) collectTranscriptSegments(value, out);
  return out;
}

/** Segments arrive pre-split; join them the way a reader would see them. */
export function joinTranscript(segments: readonly string[]): string {
  return segments.join(' ').replace(/\s+/g, ' ').trim();
}