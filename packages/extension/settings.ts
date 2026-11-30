// Extension settings — local-first (chrome.storage.local, never .sync).
declare const chrome: any;

export type MissingPolicy = 'suspend' | 'treat_safe';

export interface Settings {
  enabled: boolean;
  /** First-run consent acknowledged. */
  consent: boolean;
  /** Edge base URL. Empty string ⇒ fully offline (no network at all). */
  tauS: number;
  tauH: number;
  grayBand: number;
  missingModalityPolicy: MissingPolicy;
  annotation: boolean;
  annotationConsent: boolean;
  reduceMotion: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  enabled: false,
  consent: false,
  tauS: 0.6,
  tauH: 0.6,
  grayBand: 0,
  missingModalityPolicy: 'suspend',
  annotation: false,
  annotationConsent: false,
  reduceMotion: false,
};

export async function loadSettings(): Promise<Settings> {
  const stored = await chrome.storage.local.get(Object.keys(DEFAULT_SETTINGS));
  const merged = { ...DEFAULT_SETTINGS, ...stored };
  // `treat_risky` was removed (it behaved exactly like `suspend`); coerce legacy values.
  if (merged.missingModalityPolicy !== 'treat_safe') merged.missingModalityPolicy = 'suspend';
  return merged;
}

export async function saveSettings(patch: Partial<Settings>): Promise<void> {
  await chrome.storage.local.set(patch);
}

/** Delete ALL local data: settings and annotations. No verdict is cached to remove. */
export async function deleteAllLocalData(): Promise<void> {
  await chrome.storage.local.clear();
}
