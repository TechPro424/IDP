// Guards packages/scoring/thresholds.json, the artifact compute-thresholds.py
// writes. A calibrated file may hold any value; an uncalibrated one must still
// agree with the code defaults so the shipped numbers are not silent guesses.
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DEFAULT_THRESHOLDS } from '../src/index.js';

const path = fileURLToPath(new URL('../thresholds.json', import.meta.url));

let failures = 0;
const check = (name: string, fn: () => boolean) => {
  try {
    if (!fn()) throw new Error('false');
    console.log(`ok   ${name}`);
  } catch (err) {
    failures++;
    console.error(`FAIL ${name}: ${(err as Error).message}`);
  }
};

check('thresholds.json exists', () => existsSync(path));
const t: any = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};

check('tauS/tauH are probabilities', () => t.tauS > 0 && t.tauS <= 1 && t.tauH > 0 && t.tauH <= 1);
check('grayBand is non-negative', () => typeof t.grayBand === 'number' && t.grayBand >= 0);
check(
  'uncalibrated thresholds match the code defaults',
  () =>
    t.source !== 'default_prior' ||
    (t.tauS === DEFAULT_THRESHOLDS.tauS && t.tauH === DEFAULT_THRESHOLDS.tauH && t.grayBand === DEFAULT_THRESHOLDS.grayBand),
);

if (failures) {
  console.error(`${failures} threshold check(s) failed`);
  process.exit(1);
}
console.log('thresholds ok');
