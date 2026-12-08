import { z } from 'zod';

/**
 * A recording plan: the clicks a person would make to show the feature, written by the LLM from
 * the official docs. The recorder executes it in a real browser and films the screen.
 */
export const RecStepSchema = z.object({
  id: z.string(),
  action: z.enum(['goto', 'click', 'type', 'press', 'scroll', 'hover', 'wait']),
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
});
export type RecStep = z.infer<typeof RecStepSchema>;

export const RecPlanSchema = z.object({
  /** Sites the bot must be signed in to (empty for public pages). */
  requiresLogin: z.array(z.string()).default([]),
  steps: z.array(RecStepSchema).min(2),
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
  /** How the element was found. */
  via?: 'locator' | 'vision';
  url: string;
  title: string;
  /** Still of the screen after the step (video pixels). */
  shot: string;
  text?: string;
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
};
