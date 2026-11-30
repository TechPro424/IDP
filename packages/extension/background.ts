// Background service worker: fully local scoring, no persistence between runs.
// No full URL ever leaves the device (CHECKLIST.md §2.2).
import {
  decide,
  explain,
  Verdict,
  type SubScores,
  type Thresholds,
} from '../scoring/src/index.js';
import { deriveSubScores } from '../scoring/src/proxies.js';
import { loadSettings, saveSettings, DEFAULT_SETTINGS, type Settings } from './settings.js';

declare const chrome: any;

export interface VerdictReply {
  verdict: Verdict;
  srs?: number;
  H?: number;
  subScores?: SubScores;
  reasons: { label: string; value: string }[];
}

let settings: Settings = DEFAULT_SETTINGS;

loadSettings().then((s) => {
  settings = s;
});
chrome.storage.onChanged.addListener((changes: any, area: string) => {
  if (area === 'local') settings = { ...settings, ...Object.fromEntries(Object.entries(changes).map(([k, v]: any) => [k, v.newValue])) };
});

function thresholdPair(): Thresholds {
  return { tauS: settings.tauS, tauH: settings.tauH, grayBand: settings.grayBand };
}

async function scoreVideo(url: string, features: Parameters<typeof deriveSubScores>[0]): Promise<VerdictReply> {
  const sub: SubScores = deriveSubScores(features);
  const thresholds = thresholdPair();
  const result = decide(sub, thresholds, settings.missingModalityPolicy);
  const reasons = explain(sub);

  return { verdict: result.verdict, srs: result.SRS, H: result.H, subScores: sub, reasons };
}

chrome.runtime.onMessage.addListener((message: any, sender: any, sendResponse: (r: any) => void) => {
  switch (message?.type) {
    case 'enableFilter':
      settings = { ...settings, enabled: !!message.enabled };
      saveSettings({ enabled: !!message.enabled });
      sendResponse({ ok: true });
      return false;

    case 'getSettings':
      sendResponse(settings);
      return false;

    case 'scoreVideo':
      scoreVideo(message.url, message.features).then(sendResponse, (err) =>
        sendResponse({ verdict: Verdict.REVIEW, reasons: [{ label: 'Error', value: String(err) }] }),
      );
      return true; // async response

    case 'startAnalysis': {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs: any[]) => {
        const tab = tabs?.[0];
        if (!tab?.id) {
          sendResponse({ error: 'no active tab' });
          return;
        }
        chrome.tabs.sendMessage(tab.id, { type: 'analyzeNow' }, () => void chrome.runtime.lastError);
        sendResponse({ ok: true });
      });
      return true;
    }

    default:
      sendResponse({ ok: false, error: 'unknown message' });
      return false;
  }
});

chrome.runtime.onInstalled.addListener(() => {
  loadSettings().then((s) => {
    settings = s;
  });
});
