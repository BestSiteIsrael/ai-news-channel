import type { Recording } from './types.ts';

/**
 * The steps that show the viewer's outcome: what is on screen after the last thing the walkthrough
 * did (the answer after "run", the page after the last click), not a settings panel looked at on the
 * way. A walkthrough with no interaction ends on its last "look" (else its last step).
 */
export function resultStepIds(steps: { id: string; action: string; ok?: boolean }[]): string[] {
  const ok = steps.filter((s) => s.ok !== false);
  const acts = ['click', 'type', 'press', 'hover', 'manual'];
  let lastAct = -1;
  ok.forEach((s, i) => { if (acts.includes(s.action)) lastAct = i; });
  if (lastAct >= 0) {
    const after = ok.slice(lastAct + 1).filter((s) => s.action === 'look' || s.action === 'scroll');
    const pick = after.length ? after : [ok[lastAct]];
    return pick.map((s) => s.id);
  }
  const looks = ok.filter((s) => s.action === 'look');
  const last = looks[looks.length - 1] ?? ok[ok.length - 1];
  return last ? [last.id] : [];
}

/** What a failed outcome looks like on screen: the tutorial would end on an error, not a result. */
const OUTCOME_ERROR = /\b(permission denied|access denied|something went wrong|an (internal )?error (has )?occurred|failed to (generate|load|run|send)|quota exceeded|you('ve| have) reached your (limit|quota)|not available in your (country|region)|request failed|please try again later)\b/i;

export class OutcomeFailed extends Error {}

/** The error shown on the outcome screen, if the walkthrough's result is a failure message. */
export function outcomeError(rec: Pick<Recording, 'steps'>): string | undefined {
  const ids = resultStepIds(rec.steps);
  for (const s of rec.steps.filter((x) => ids.includes(x.id))) {
    const m = (s.pageText ?? '').match(OUTCOME_ERROR);
    if (m) {
      const at = (s.pageText ?? '').indexOf(m[0]);
      return `${s.id} shows "${(s.pageText ?? '').slice(at, at + 90).trim()}"`;
    }
  }
  return undefined;
}
