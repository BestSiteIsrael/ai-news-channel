import { z } from 'zod';
import { chatJson } from '../lib/llm.ts';
import { loadChannel } from '../lib/config.ts';
import { domainOf, log } from '../lib/util.ts';
import type { Story } from '../types.ts';
import { RecStepSchema, type RecPlan } from './types.ts';

/** Sites that only work signed in: plans that touch them are recorded on the station (the owner's PC). */
export const LOGIN_SITES = /(^|\.)(claude\.ai|chatgpt\.com|chat\.openai\.com|gemini\.google\.com|mail\.google\.com|calendar\.google\.com|drive\.google\.com|docs\.google\.com|notebooklm\.google\.com|aistudio\.google\.com|notion\.so|copilot\.microsoft\.com|perplexity\.ai)$/i;

const PlanOut = z.object({
  topic: z.string(),
  episodeTitle: z.string(),
  description: z.string(),
  tags: z.array(z.string()).default([]),
  thumbnailText: z.string(),
  steps: z.array(RecStepSchema).min(3).max(18),
});
export type PlannedEpisode = Omit<z.infer<typeof PlanOut>, 'steps'> & { plan: RecPlan; where: 'station' | 'cloud' };

export function whereFor(plan: RecPlan): 'station' | 'cloud' {
  return plan.steps.some((s) => s.action === 'goto' && s.url && LOGIN_SITES.test(domainOf(s.url))) ? 'station' : 'cloud';
}

/** Turn the researched topic into the clicks a person would make to show it, screen by screen. */
export async function planRecording(story: Story): Promise<PlannedEpisode> {
  const ch = loadChannel();
  const pages = (story.pages ?? []).map((p) => `### ${p.id} (${p.kind}) ${p.title}\nURL: ${p.url}\n${p.text}`).join('\n\n');
  const out = await chatJson(
    [
      {
        role: 'system',
        content: [
          `You direct the screen recording of a "how to" video for "${ch.name}" (audience: ${ch.audience}).`,
          `A bot will perform your steps in a real Chrome window and film them, like a person showing a friend how it is done.`,
          process.env.RECORD_WHERE === 'cloud'
            ? `The bot is NOT signed in anywhere: use only public pages that work without an account (no claude.ai, chatgpt.com, gemini.google.com or Google apps). It must never sign in, sign up, enter passwords, pay, upgrade, or delete anything.`
            : `The bot is already signed in to its own Google, Claude (claude.ai) and ChatGPT (chatgpt.com) accounts. It must never sign in, sign up, enter passwords, pay, upgrade, or delete anything.`,
          ``,
          `Write 6-14 steps. Actions:`,
          `- goto {url}: open a page (always the first step). Use the product's real app URL (https://claude.ai/new, https://chatgpt.com/, https://gemini.google.com/app, a GitHub repo URL…) or a URL that appears in the research.`,
          `- click {target}: click the element whose VISIBLE LABEL is target, written exactly as it appears on screen (e.g. "Settings", "Connectors", "Browse connectors", "Connect", "Code"). Use labels from the docs; one element per step.`,
          `- type {target, text}: click the field labelled target (its placeholder or label, e.g. "Message Claude", "Ask anything") and type text.`,
          `- press {key}: e.g. Enter to send a prompt. Add waitAfter: 15-25 seconds when an AI answer has to appear.`,
          `- scroll {target?}: scroll to the heading/text target, or down one screen when no target. Use it to show the key part of a page (e.g. the "Installation" section of a README).`,
          `- hover {target}, wait {waitAfter}.`,
          `Every step has a short "note" describing what it shows ("Open Settings from the profile menu"). Mark steps that may not exist for every account as optional.`,
          ``,
          `Structure: open the place where the feature lives -> the setup clicks from the docs -> USE the feature once with a realistic, impressive example prompt -> wait for the result. For a GitHub project: open the repo, show what it does (scroll to the key sections), show the install/usage section; if it can be used inside claude.ai or chatgpt.com through the UI (e.g. uploading a skill, adding a connector/app), continue there.`,
          `Only use what the research pages support. If the docs give a navigation path (e.g. "Settings > Connectors"), follow it click by click.`,
          ``,
          `Also write: topic (the feature/tool name), episodeTitle (YouTube title, "How to …"/benefit-first, max 70 chars), description (2 sentences), tags (8-12), thumbnailText (max 4 words).`,
          `Respond with JSON: {"topic","episodeTitle","description","tags":[],"thumbnailText","steps":[{"id":"r1","action","url"?,"target"?,"text"?,"key"?,"note","optional"?,"waitAfter"?}]}`,
        ].join('\n'),
      },
      { role: 'user', content: `Topic: ${story.title}\nWhy it was picked: ${story.reason ?? ''}\n\nResearch:\n${pages}`.slice(0, 30000) },
    ],
    PlanOut,
    6000,
  );
  const steps = out.steps.map((s, i) => ({ ...s, id: `r${i + 1}` }));
  if (steps[0]?.action !== 'goto') throw new Error('recording plan must start with goto');
  const plan: RecPlan = { requiresLogin: [], steps };
  const where = whereFor(plan);
  if (process.env.RECORD_WHERE === 'cloud' && where === 'station') throw new Error('plan needs signed-in sites but only public pages are allowed today');
  plan.requiresLogin = [...new Set(steps.filter((s) => s.action === 'goto' && s.url && LOGIN_SITES.test(domainOf(s.url))).map((s) => domainOf(s.url!)))];
  log(`plan: "${out.episodeTitle}" — ${steps.length} steps, recorded on the ${where}${plan.requiresLogin.length ? ` (signed in: ${plan.requiresLogin.join(', ')})` : ''}`);
  for (const s of steps) log(`  ${s.id} ${s.action} ${s.target ?? s.url ?? s.key ?? ''}${s.text ? ` "${s.text}"` : ''} — ${s.note}`);
  const { steps: _omit, ...meta } = out;
  void _omit;
  return { ...meta, plan, where };
}
