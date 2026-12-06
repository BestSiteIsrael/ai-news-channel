import { z } from 'zod';
import { chatJson } from '../lib/llm.ts';
import { log, warn } from '../lib/util.ts';
import type { Episode, Script, Story } from '../types.ts';

const CheckSchema = z.object({
  unsupportedClaims: z.array(z.string()),
  revisedNarration: z.string(),
  revisedKeyPoints: z.array(z.string()).optional(),
});

/**
 * Second, independent pass: compare every narrated claim with the source text and
 * rewrite the narration without anything the source does not support.
 */
async function checkText(text: string, keyPoints: string[], story: Story) {
  return chatJson(
    [
      {
        role: 'system',
        content: `You are a strict fact-checker for a news video. Compare the NARRATION and KEY POINTS with the SOURCE TEXT.
List every factual claim (numbers, names, dates, capabilities, prices, availability, quotes) that the source does NOT clearly support.
Analysis framed as opinion ("this could matter because…") is allowed. Attributed company claims are allowed if the source contains them.
Then return the narration rewritten with unsupported claims removed or softened, keeping length, tone and flow. If everything is supported, return it unchanged.
Respond with JSON: {"unsupportedClaims":[],"revisedNarration":"","revisedKeyPoints":[]}`,
      },
      {
        role: 'user',
        content: `SOURCE TEXT (${story.source}):\n${story.sourceText}\n\nNARRATION:\n${text}\n\nKEY POINTS:\n${keyPoints.map((k) => `- ${k}`).join('\n')}`,
      },
    ],
    CheckSchema,
    1800,
  );
}

export async function factCheck(script: Script, stories: Story[]): Promise<Episode['factCheck']> {
  const report: Episode['factCheck'] = [];
  for (let i = 0; i < script.segments.length; i++) {
    const seg = script.segments[i];
    const story = stories.find((s) => s.id === seg.storyId);
    if (!story) continue;
    try {
      const r = await checkText(seg.narration, seg.keyPoints, story);
      if (r.unsupportedClaims.length) {
        seg.narration = r.revisedNarration;
        if (r.revisedKeyPoints?.length && r.revisedKeyPoints.length >= 2) seg.keyPoints = r.revisedKeyPoints.slice(0, 4);
      }
      report.push({ segmentIndex: i, removedClaims: r.unsupportedClaims });
      log(`fact-check segment ${i + 1}: ${r.unsupportedClaims.length} unsupported claim(s) removed`);
    } catch (e) {
      warn(`fact-check segment ${i + 1} failed: ${(e as Error).message}`);
      report.push({ segmentIndex: i, removedClaims: ['FACT-CHECK FAILED — review manually'] });
    }
  }
  // Shorts are published on their own, so they get their own check.
  for (let j = 0; j < script.shorts.length; j++) {
    const sh = script.shorts[j];
    const story = stories.find((s) => s.id === sh.storyId);
    if (!story) continue;
    try {
      const r = await checkText(sh.narration, sh.keyPoints, story);
      if (r.unsupportedClaims.length) {
        sh.narration = r.revisedNarration;
        if (r.revisedKeyPoints?.length && r.revisedKeyPoints.length >= 2) sh.keyPoints = r.revisedKeyPoints.slice(0, 3);
      }
      report.push({ segmentIndex: 100 + j, removedClaims: r.unsupportedClaims });
      log(`fact-check short ${j + 1}: ${r.unsupportedClaims.length} unsupported claim(s) removed`);
    } catch (e) {
      warn(`fact-check short ${j + 1} failed: ${(e as Error).message}`);
      report.push({ segmentIndex: 100 + j, removedClaims: ['FACT-CHECK FAILED — review manually'] });
    }
  }
  return report;
}
