import { extractTextFeatures } from '../src/text.js';

(async () => {
  const text = 'Hello world! Hello again. Test test test.';
  const features = await extractTextFeatures(text);
  console.log('Text features:', features);
  for (const key of ['tokenEntropy', 'typeTokenRatio', 'repeatedNgramRatio', 'gzipRatio', 'sentenceLengthVariance'] as const) {
    if (features[key] === undefined) throw new Error(`${key} missing`);
  }
  if (features.gzipRatio! <= 0) throw new Error('gzipRatio should be positive for non-empty text');

  // Duration turns a transcript into a rate; without it the fields are absent.
  const timed = await extractTextFeatures('one two three four five six seven eight nine ten', 60);
  if (timed.wordCount !== 10) throw new Error(`wordCount ${timed.wordCount}`);
  if (Math.abs((timed.wordsPerMinute ?? 0) - 10) > 0.001) throw new Error(`wpm ${timed.wordsPerMinute}`);
  if ('wordsPerMinute' in features) throw new Error('wordsPerMinute must be absent without a duration');

  const empty = await extractTextFeatures('   ');
  if (Object.keys(empty).length !== 0) throw new Error('Empty text should yield no features');
  console.log('Text test passed.');
})();
