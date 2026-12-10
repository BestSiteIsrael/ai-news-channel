import { z } from 'zod';
import { chatJson } from '../lib/llm.ts';
import { log, warn } from '../lib/util.ts';
import type { Episode, Script, Story } from '../types.ts';

const CheckSchema = z.object({
  fixes: z.array(
    z.object({
      id: z.string(),
      unsupportedClaims: z.array(z.string()),
      revisedNarration: z.string(),
      revisedCode: z.string().optional(),
    }),
  ),
});

/**
 * Independent second pass over the whole script: every claim, step, command and number
 * is compared with the research pages; unsupported parts are rewritten out.
 */
export async function factCheck(script: Script, story: Story, screen?: string): Promise<Episode['factCheck']> {
  const first = await factCheckOnce(script, story, screen);
  if (first[0]?.segmentIndex !== -1) return first;
  log('fact-check: retrying once');
  return factCheckOnce(script, story, screen);
}

async function factCheckOnce(script: Script, story: Story, screen?: string): Promise<Episode['factCheck']> {
  const pages =
    (story.pages ?? []).map((p) => `<page id="${p.id}" url="${p.url}">\n${p.text}\n</page>`).join('\n\n') +
    // What the recording shows (step actions, exact labels, scrubbed screen text): narration of on-screen steps is checked against it.
    (screen ? `\n\n<page id="screen" url="the screen recording">\n${screen}\n</page>` : '');
  const items = [
    ...script.scenes.map((s) => ({ id: s.id, narration: s.narration, code: s.visual.kind === 'code' ? s.visual.code : undefined, bullets: s.bullets })),
    // Walkthrough shorts are cuts of the scenes above and have no narration of their own.
    ...script.shorts.filter((s) => s.narration).map((s) => ({ id: s.id, narration: s.narration, code: undefined, bullets: s.tips })),
  ];
  try {
    const r = await chatJson(
      [
        {
          role: 'system',
          content: `You are a strict fact-checker for a tutorial video. Compare every item's narration, code and bullets with the SOURCE PAGES.
Flag anything the pages do not clearly support: features, steps, menu or button names, commands, API names, prices, limits, availability, numbers, quotes. The page with id "screen" is the recording itself: menu/button names and results must match it exactly. Also flag time-sensitive novelty claims (\"today\", \"now available\", \"new\", \"just launched\") and blanket promises (\"always\", \"never\", \"every\", \"instantly\", \"guaranteed\") unless a page states them.
Opinions clearly framed as opinions ("this is handy if…") are fine. Attributed company claims are fine if the pages contain them.
Return ONLY the items that need a fix, with the narration rewritten so unsupported parts are removed or softened (same length, tone and flow).
If code contains anything not in the pages, return revisedCode copied from the pages, or an empty string to drop the code.
Respond with JSON: {"fixes":[{"id":"s3","unsupportedClaims":[],"revisedNarration":"","revisedCode":""}]}`,
        },
        { role: 'user', content: `SOURCE PAGES:\n${pages}\n\nSCRIPT ITEMS:\n${JSON.stringify(items, null, 1)}` },
      ],
      CheckSchema,
      10000,
    );
    const report: Episode['factCheck'] = [];
    for (const f of r.fixes) {
      if (!f.unsupportedClaims.length) continue;
      const scene = script.scenes.find((s) => s.id === f.id);
      const short = script.shorts.find((s) => s.id === f.id);
      const target = scene ?? short;
      if (!target) continue;
      if (f.revisedNarration.trim().length > 20) target.narration = f.revisedNarration;
      if (scene && scene.visual.kind === 'code' && f.revisedCode !== undefined) {
        scene.visual = f.revisedCode.trim() ? { ...scene.visual, code: f.revisedCode } : { kind: 'card', text: scene.title };
      }
      report.push({ segmentIndex: scene ? script.scenes.indexOf(scene) : 100 + script.shorts.indexOf(short!), removedClaims: f.unsupportedClaims });
    }
    log(`fact-check: ${report.reduce((a, x) => a + x.removedClaims.length, 0)} unsupported claim(s) removed in ${report.length} item(s)`);
    return report;
  } catch (e) {
    warn(`fact-check failed: ${(e as Error).message}`);
    return [{ segmentIndex: -1, removedClaims: ['FACT-CHECK FAILED — review manually'] }];
  }
}
