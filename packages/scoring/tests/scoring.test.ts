import {
  decide, explain, Verdict, DEFAULT_THRESHOLDS,
  MISSING_MODALITY_POLICY, makeLogisticFusion, fuseAnd, passesBlockThresholds, computeH,
} from '../src/index.js';
import { deriveSubScores } from '../src/proxies.js';

// Weighted max: one strong dimension must not be averaged away by a mild one.
{
  const h = computeH({ Hatt: 0.20, Hsub: 1.0 }) as number;
  if (h < 0.7) throw new Error(`strong Hsub should carry H, got ${h}`);
  const balance = computeH({ Hatt: 0.5, Hsub: 0.5 }) as number;
  if (Math.abs(balance - 0.5) > 1e-9) throw new Error('balanced dimensions must stay put');
  if (computeH({ Hatt: 0.3 }) !== undefined) throw new Error('one dimension alone must not yield H');
}

(() => {
  // Clear block.
  if (decide({ S: 0.9, Hatt: 0.9, Hsub: 0.9 }).verdict !== Verdict.BLOCK) throw new Error('expected BLOCK');
  // Clear allow.
  if (decide({ S: 0.1, Hatt: 0.1, Hsub: 0.1 }).verdict !== Verdict.ALLOW) throw new Error('expected ALLOW');

  // Just under the line → REVIEW; at the line → BLOCK.
  const band = decide({ S: 0.55, Hatt: 0.95, Hsub: 0.95 }, { ...DEFAULT_THRESHOLDS, grayBand: 0.1 });
  if (band.verdict !== Verdict.REVIEW) throw new Error(`expected REVIEW in gray band, got ${band.verdict}`);

  // Missing S honours policy.
  if (decide({ Hatt: 0.9, Hsub: 0.9 }, DEFAULT_THRESHOLDS, MISSING_MODALITY_POLICY.TREAT_SAFE).verdict !== Verdict.ALLOW) {
    throw new Error('TREAT_SAFE should ALLOW');
  }
  if (decide({ Hatt: 0.9, Hsub: 0.9 }, DEFAULT_THRESHOLDS, MISSING_MODALITY_POLICY.SUSPEND).verdict !== Verdict.REVIEW) {
    throw new Error('SUSPEND should REVIEW');
  }
  // At the line both ways → BLOCK (the band must not raise the block line).
  const atLine = decide({ S: 0.6, Hatt: 0.6, Hsub: 0.6 }, DEFAULT_THRESHOLDS);
  if (atLine.verdict !== Verdict.BLOCK) throw new Error(`at-line scores should BLOCK, got ${atLine.verdict}`);
  if (!passesBlockThresholds({ S: 0.6, Hatt: 0.6, Hsub: 0.6 })) {
    throw new Error('at-line scores should pass block thresholds');
  }
  if (decide({ S: 0.52, Hatt: 0.52, Hsub: 0.52 }, { ...DEFAULT_THRESHOLDS, grayBand: 0.1 }).verdict !== Verdict.REVIEW) {
    throw new Error('just below the line should REVIEW');
  }
  // Regression: a known-human video scored S 0.563 / Hatt 0.502 / Hsub 1.0 and the
  // default band turned that into an overlay. Below tau is now ALLOW by default.
  if (decide({ S: 0.5625584737266224, Hatt: 0.5016647877409464, Hsub: 1 }).verdict !== Verdict.ALLOW) {
    throw new Error('sub-threshold human video must ALLOW at defaults');
  }
  if (passesBlockThresholds({ S: 0.65, Hatt: 0.9, Hsub: 0.9 }, { tauS: 0.7, tauH: 0.6, grayBand: 0 })) {
    throw new Error('S below tauS must not pass block thresholds');
  }
  if (passesBlockThresholds({ Hatt: 0.9, Hsub: 0.9 })) throw new Error('missing S must not pass');

  // Speech density raises Hatt without touching the visual terms.
  const visual = { cutsPerMinute: 0, asiCV: 0.1, staticFrameRatio: 0.2 };
  const calm = deriveSubScores({ audio: { voicedRatio: 0.2 }, visual }).Hatt!;
  const relentless = deriveSubScores({ audio: { voicedRatio: 0.78 }, visual }).Hatt!;
  if (!(relentless > calm)) throw new Error(`speech density must raise Hatt (${calm} -> ${relentless})`);
  if (relentless > 1) throw new Error('Hatt must stay in [0,1]');
  if (deriveSubScores({ audio: {}, visual }).Hatt !== deriveSubScores({ visual }).Hatt) {
    throw new Error('absent audio must not shift Hatt');
  }

  // Missing H → REVIEW regardless.
  if (decide({ S: 0.9 }).verdict !== Verdict.REVIEW) throw new Error('missing H should REVIEW');

  // Logistic fusion is a real function of [S, H, S*H].
  const logistic = makeLogisticFusion();
  const lo = logistic({ S: 0.2, Hatt: 0.2, Hsub: 0.2 })!;
  const hi = logistic({ S: 0.8, Hatt: 0.8, Hsub: 0.8 })!;
  if (!(hi > lo)) throw new Error('logistic fusion not monotonic');
  if (!(fuseAnd({ S: 0.3, Hatt: 0.7, Hsub: 0.7 }) === 0.3)) throw new Error('fuseAnd should be min(S,H)');

  const rows = explain({ S: 0.9, Hatt: 0.9, Hsub: 0.9 });
  if (rows.length !== 3) throw new Error('explain should return 3 rows');

  console.log('Scoring test passed.');
})();
