import { z } from 'zod';

/**
 * A recording plan: the clicks a person would make to show the feature, written by the LLM from
 * the official docs. The recorder executes it in a real browser and films the screen.
 */
export const RecStepSchema = z.object({
  id: z.string(),
  action: z.enum(['goto', 'click', 'type', 'press', 'scroll', 'hover', 'wait', 'look', 'manual']),
  /** goto: the URL. */
  url: z.string().optional(),
  /** click/type/hover/scroll: the visible label of the element, as a person would describe it. */
  target: z.string().optional(),
  /** type: the text to type. */
  text: z.string().optional(),
  /** press: the key, e.g. Enter. */
  key: z.string().optional(),
  /** What this step shows, in plain words (used later to write the narration). */
  note: z.string(),
  /** When true, a failure here does not stop the recording. */
  optional: z.boolean().optional(),
  /** Seconds to wait after the action (e.g. for an AI answer to stream in). */
  waitAfter: z.number().optional(),
  /**
   * look: wait (up to `timeout` s) until the text `target` is on screen and record its box, without
   *       clicking, so the editor frames it (e.g. the event title inside Claude's answer).
   * manual: a person does this step in the recorded window (e.g. a sign-in consent click the bot must
   *       not make). The recorder waits until `target` is visible again on the main page, up to `timeout` s.
   */
  timeout: z.number().optional(),
  /**
   * Wait after the action until a page probe (src/record/probes.ts) reports a settled result (e.g. a
   * model has converged), checking every 0.25 s, at most `timeout` seconds; not settled = the step fails.
   */
  until: z.object({ probe: z.string(), timeout: z.number() }).optional(),
  /** Read a page probe after the step (stored with the step; a library entry can require it). */
  probe: z.string().optional(),
  /**
   * Verified library recipes only: a CSS selector for a control that has no accessible name (e.g. an
   * icon or a canvas). `target` stays the words a person would use for it; the selector only finds it.
   */
  selector: z.string().optional(),
});
export type RecStep = z.infer<typeof RecStepSchema>;

export const RecPlanSchema = z.object({
  /** Sites the bot must be signed in to (empty for public pages). */
  requiresLogin: z.array(z.string()).default([]),
  steps: z.array(RecStepSchema).min(2),
  /** 'app': a live tool whose result is on the first screen; never scroll it away (no dwell scrolling). */
  screen: z.enum(['page', 'app']).optional(),
});
export type RecPlan = z.infer<typeof RecPlanSchema>;

export type Box = { x: number; y: number; w: number; h: number };

export type RecStepResult = {
  id: string;
  action: RecStep['action'];
  note: string;
  ok: boolean;
  error?: string;
  /** Seconds from the start of recording.mp4. */
  tStart: number;
  /** When the click/keypress/type happened. */
  tAction: number;
  tEnd: number;
  /** Element box in video pixels (null when the action has no target or it was not found). */
  box?: Box;
  /** manual steps: how long the person took (the editor compresses this wait). */
  waited?: number;
  /** How the element was found. */
  via?: 'locator' | 'vision';
  url: string;
  title: string;
  /** Still of the screen after the step (video pixels). */
  shot: string;
  text?: string;
  /** The control's visible label (click/type/hover/look), e-mails removed. */
  target?: string;
  /** Visible text of the screen after the step, with e-mails and private names removed (grounds the narration). */
  pageText?: string;
  /** Pixels scrolled slowly after the step to show the page (footage for the voice). */
  dwell?: number;
  /** Still of the screen right after the action, before the dwell (when there was one). */
  actShot?: string;
  /** When the dwell scroll started (the page had loaded and settled). */
  tDwell?: number;
  /** A page probe read after the step (and how long the step waited for it to settle). */
  probe?: { name: string; result: Record<string, unknown>; problem?: string; summary: string; waited?: number };
};

/** How the take was made English-only (or why takes were rejected). */
export type LanguageReport = {
  preflight?: { host: string; lang: string; route?: string; ok: boolean };
  /** Session routes applied from the start of the accepted take (e.g. google-hl). */
  routes: string[];
  takes: { n: number; result: 'accepted' | 'rejected'; reason?: string; step?: string; host?: string; route?: string; ocrFrames?: number }[];
};

export type Recording = {
  episodeId: string;
  createdAt: string;
  /** Where it was recorded: the station (signed-in Chrome) or the cloud (public pages only). */
  where: 'station' | 'cloud';
  width: number;
  height: number;
  fps: number;
  video: string;
  duration: number;
  steps: RecStepResult[];
  /** Near-blank stretches (loading / white screens) the editor never holds on or plays through. */
  blank?: [number, number][];
  language?: LanguageReport;
};
