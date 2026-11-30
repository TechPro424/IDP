import { collectTranscriptSegments, joinTranscript } from '../src/transcript.js';

// Shaped like a real InnerTube get_transcript response: both segment shapes, nested
// several levels deep, plus unrelated nodes that must be ignored.
const response = {
  actions: [
    {
      updateEngagementPanelAction: {
        content: {
          transcriptRenderer: {
            body: {
              transcriptBodyRenderer: {
                cueGroups: [
                  {
                    transcriptCueGroupRenderer: {
                      cues: [
                        { transcriptCueRenderer: { cue: { simpleText: 'Hello there' } } },
                        {
                          transcriptCueRenderer: {
                            cue: { runs: [{ text: 'and welcome' }, { text: ' back' }] },
                          },
                        },
                      ],
                    },
                  },
                ],
              },
            },
          },
        },
      },
    },
  ],
  modern: { transcriptSegmentRenderer: { snippet: { runs: [{ text: 'Modern' }, { text: ' shape' }] } } },
  irrelevant: { snippet: { simpleText: 'not a segment' } },
};

const segments = collectTranscriptSegments(response);
const expected = ['Hello there', 'and welcome back', 'Modern shape'];
if (JSON.stringify(segments) !== JSON.stringify(expected)) {
  throw new Error(`segments ${JSON.stringify(segments)}`);
}

const joined = joinTranscript(segments);
if (joined !== 'Hello there and welcome back Modern shape') throw new Error(`joined "${joined}"`);

// Whitespace in the source is collapse-worthy: segments arrive with stray newlines.
if (joinTranscript([' one\n', 'two  ']) !== 'one two') throw new Error('join must normalise whitespace');

if (collectTranscriptSegments(null).length !== 0) throw new Error('null must yield nothing');
if (collectTranscriptSegments({}).length !== 0) throw new Error('an empty object must yield nothing');

console.log('Transcript test passed.');