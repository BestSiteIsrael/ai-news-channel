import { pageControls } from './controls.ts';
import { z } from 'zod';
import { chatJson } from '../lib/llm.ts';
import { loadChannel } from '../lib/config.ts';
import { domainOf, log, warn } from '../lib/util.ts';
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
export async function planRecording(story: Story, rejected: string[] = []): Promise<PlannedEpisode> {
  const ch = loadChannel();
  const pages = (story.pages ?? []).map((p) => `### ${p.id} (${p.kind}) ${p.title}\nURL: ${p.url}\n${p.text}`).join('\n\n');
  // Public screens only: read the controls that really exist on the topic's pages (non-repo pages first:
  // a live app or demo is where a viewer can do something).
  let controls = '';
  if (process.env.RECORD_WHERE === 'cloud') {
    const urls = [...new Set((story.pages ?? []).map((p) => p.url))].sort((a, b) => Number(/github\.com/.test(a)) - Number(/github\.com/.test(b))).slice(0, 3);
    const found = await pageControls(urls).catch(() => []);
    if (found.length) controls = `\n\nCONTROLS ACTUALLY ON THESE PAGES (role: visible label). Click/type ONLY labels from this list, written exactly as here:\n${found.map((f) => `URL ${f.url}\n${f.controls.join('\n')}`).join('\n\n')}`;
  }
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
          `A tutorial shows a person DOING something: at least 2 clicks/typing steps that visibly change the screen (open a tab, run a demo, switch a setting, search, copy a command…). Never open the same page twice, never repeat a step, at most 3 scrolls in a row, and the last steps show the visible result of the actions.`,
          `Only use what the research pages support. If the docs give a navigation path (e.g. "Settings > Connectors"), follow it click by click.`,
          ``,
          `Also write: topic (the feature/tool name), episodeTitle (YouTube title, "How to …"/benefit-first, max 70 chars), description (2 sentences), tags (8-12), thumbnailText (max 4 words).`,
          `Respond with JSON: {"topic","episodeTitle","description","tags":[],"thumbnailText","steps":[{"id":"r1","action","url"?,"target"?,"text"?,"key"?,"note","optional"?,"waitAfter"?}]}`,
        ].join('\n'),
      },
      { role: 'user', content: `Topic: ${story.title}\nWhy it was picked: ${story.reason ?? ''}${rejected.length ? `\n\nAn earlier plan for this topic was rejected: ${rejected.join('; ')}. Write a real walkthrough this time: at least 2 clicks/typing steps on controls named in the research (a demo, a playground, a tab, a Copy button, a search box...), ending with a look/scroll at the result.` : ''}\n\nResearch:\n${pages.slice(0, 22000)}${controls}`.slice(0, 34000) },
    ],
    PlanOut,
    6000,
  );
  const guarded = guardPlan({ requiresLogin: [], steps: out.steps.map((s, i) => ({ ...s, id: `r${i + 1}` })) });
  if (guarded.dropped.length) warn(`plan: dropped sign-in / credential steps: ${guarded.dropped.join('; ')}`);
  const steps = guarded.plan.steps;
  if (steps[0]?.action !== 'goto') throw new Error('recording plan must start with goto');
  if (steps.length < 3) throw new Error('recording plan has fewer than 3 safe steps');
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

/** Credential / sign-in steps the bot must never perform, whatever the planner wrote. */
const SIGN_IN_TARGET = /\b(e-?mail|phone|password|passcode|username|sign[ -]?in|log[ -]?in|verification code|one-time code|card number)\b/i;
const EMAIL_TEXT = /[\w.+-]+@[\w-]+(\.[\w-]+)+/;

/**
 * Deterministic safety pass over a recording plan: a step that types into a sign-in / credential
 * field, types an e-mail address, or clicks a sign-in button ends the plan there (the steps after it
 * would depend on it). Placeholders like {{DEMO_GOOGLE_ACCOUNT}} on a click (choosing an approved,
 * already signed-in demo account) are allowed.
 */
export function guardPlan(plan: RecPlan): { plan: RecPlan; dropped: string[] } {
  const keep: RecPlan['steps'] = [];
  const dropped: string[] = [];
  for (const [i, st] of plan.steps.entries()) {
    const typesCredential = st.action === 'type' && (SIGN_IN_TARGET.test(st.target ?? '') || EMAIL_TEXT.test(st.text ?? '') || /\{\{/.test(st.text ?? ''));
    const clicksSignIn = (st.action === 'click' || st.action === 'press') && /^(sign[ -]?in|log[ -]?in|next)$/i.test((st.target ?? '').trim()) && plan.steps.slice(0, i).some((p) => p.action === 'type' && SIGN_IN_TARGET.test(p.target ?? ''));
    if (typesCredential || clicksSignIn) {
      dropped.push(...plan.steps.slice(i).map((x) => `${x.id} ${x.action} ${x.target ?? x.url ?? ''}`));
      break;
    }
    keep.push(st);
  }
  return { plan: { ...plan, steps: keep }, dropped };
}
