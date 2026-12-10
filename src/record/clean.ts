import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import ffmpegPath from 'ffmpeg-static';
import { closeOcr, sampleTimes, scanImage, scanVideo } from '../lang/ocr.ts';
import { LanguageGateError, routeFor } from '../lang/switch.ts';
import { describeForeign } from '../lang/text.ts';
import { log, warn } from '../lib/util.ts';
import { preflight, record, TakeRejected, type RecordOptions } from './station.ts';
import type { LanguageReport, RecPlan, Recording } from './types.ts';
import { OutcomeFailed, outcomeError } from './outcome.ts';
import { QualityRejected, recordingQuality } from './quality.ts';

/**
 * A clean English-only recording, without anyone having to change a setting:
 *   1. preflight: the first screen's real language, fixed through a supported session route;
 *   2. takes: every screen is checked as it appears (page text, frames, accessible names); a foreign
 *      screen rejects the take, the route that verifiably fixes it is learned, and a new take starts
 *      with that route applied from the first request;
 *   3. the accepted take is read back with local OCR (every 0.5 s and around every step) for foreign
 *      text and e-mail addresses the page text could not show (images, canvas, transitions).
 * Rejected takes are kept only locally (work/<id>/takes/rejected-*) and are never used.
 * Throws LanguageGateError when a screen cannot be made English (the caller falls back to another topic).
 */
export async function recordClean(plan: RecPlan, opts: RecordOptions & { maxTakes?: number; /** Fixtures only: skip the tutorial check (they test the language gate). */ skipTutorialCheck?: boolean }): Promise<Recording> {
  const recDir = opts.outDir;
  const takesDir = path.join(path.dirname(recDir), 'takes');
  mkdirSync(takesDir, { recursive: true });
  const report: LanguageReport = { routes: [...(opts.routes ?? [])], takes: [] };
  const save = () => writeFileSync(path.join(takesDir, 'language-report.json'), JSON.stringify(report, null, 2));

  const pf = await preflight(plan, { ...opts, routes: report.routes }).catch((e) => {
    if (e instanceof LanguageGateError) {
      report.preflight = { host: e.host, lang: '?', ok: false };
      save();
    }
    throw e;
  });
  report.preflight = { host: pf.check.host, lang: pf.check.lang, route: pf.route, ok: true };
  if (pf.route && !report.routes.includes(pf.route)) report.routes.push(pf.route);
  log(`lang preflight: ${pf.check.host} lang=${pf.check.lang || '-'} ${pf.route ? `English via ${pf.route}` : 'English as rendered'}`);

  const max = opts.maxTakes ?? 3;
  for (let n = 1; n <= max; n++) {
    const dir = path.join(takesDir, `take-${n}`);
    rmSync(dir, { recursive: true, force: true });
    let rec: Recording;
    try {
      rec = await record(plan, { ...opts, outDir: dir, routes: report.routes });
    } catch (e) {
      if (!(e instanceof TakeRejected)) throw e;
      reject(dir, takesDir, n, e.message);
      report.takes.push({ n, result: 'rejected', reason: e.message, step: e.stepId, host: e.check.host, route: e.route });
      save();
      if (!e.route || report.routes.includes(e.route)) throw new LanguageGateError('unswitchable', e.check.host, describeForeign(e.check.foreign));
      report.routes.push(e.route);
      log(`lang: take ${n} rejected at ${e.stepId} (${e.check.host}); ${e.route} verified English, retaking with it from the start`);
      continue;
    }

    // Read the footage itself: what page text cannot vouch for.
    const boundaries = rec.steps.flatMap((s) => [s.tStart, s.tAction, s.tEnd]);
    const scan = await scanVideo(path.join(dir, rec.video), sampleTimes(rec.duration, 0.5, boundaries), path.join(dir, 'ocr-findings'));
    // The step screenshots are what the script writer may see: they are read too.
    for (const st of rec.steps) {
      if (!st.shot || !existsSync(path.join(dir, st.shot))) continue;
      const r = await scanImage(path.join(dir, st.shot));
      if (r.foreign.length || r.emails) scan.findings.push({ t: (st.tEnd + st.tStart) / 2, foreign: r.foreign, emails: r.emails });
      scan.frames++;
    }
    await closeOcr();
    const foreign = scan.findings.filter((f) => f.foreign.length);
    const emails = scan.findings.filter((f) => f.emails);
    if (foreign.length || emails.length) {
      const at = (foreign[0] ?? emails[0]).t;
      const step = rec.steps.find((s) => at >= s.tStart - 0.5 && at <= s.tEnd + 0.5) ?? rec.steps[rec.steps.length - 1];
      const host = (() => {
        try {
          return new URL(step.url).host;
        } catch {
          return '';
        }
      })();
      const reason = foreign.length
        ? `OCR found non-English text in ${foreign.length} frame(s) from ${foreign[0].t.toFixed(1)}s (${describeForeign(foreign.flatMap((f) => f.foreign))}) near ${step.id} on ${host}`
        : `OCR found an e-mail address on screen in ${emails.length} frame(s) from ${emails[0].t.toFixed(1)}s near ${step.id}`;
      reject(dir, takesDir, n, reason);
      report.takes.push({ n, result: 'rejected', reason, step: step.id, host, ocrFrames: scan.frames });
      save();
      const r = routeFor(step.url);
      if (foreign.length && r && !report.routes.includes(r.name)) {
        report.routes.push(r.name);
        warn(`lang: take ${n} rejected by OCR; retaking with ${r.name}`);
        continue;
      }
      if (foreign.length) throw new LanguageGateError('unswitchable', host, reason);
      throw new Error(`privacy: ${reason}; the on-screen shield missed it, so this topic stops here`);
    }

    // The outcome must be a result, not an error screen (a retake would show the same error).
    const failed = outcomeError(rec);
    if (failed) {
      report.takes.push({ n, result: 'rejected', reason: `outcome is an error: ${failed}` });
      writeFileSync(path.join(dir, 'REJECTED.txt'), `outcome is an error: ${failed}\n`);
      renameSync(dir, path.join(path.dirname(dir), `rejected-${path.basename(dir)}`));
      save();
      throw new OutcomeFailed(`the walkthrough's outcome is an error screen (${failed})`);
    }

    // A tutorial, not a page read aloud: every required step worked and each action changed the screen.
    const weak = opts.skipTutorialCheck ? [] : recordingQuality(rec, dir, plan);
    if (weak.length) {
      const reason = `not a usable tutorial: ${weak.join('; ')}`;
      report.takes.push({ n, result: 'rejected', reason });
      writeFileSync(path.join(dir, 'REJECTED.txt'), `${reason}\n`);
      renameSync(dir, path.join(path.dirname(dir), `rejected-${path.basename(dir)}`));
      save();
      throw new QualityRejected(reason);
    }

    // Accepted: becomes rec/ (the only recording the pipeline reads).
    rec.blank = blankStretches(path.join(dir, rec.video));
    report.takes.push({ n, result: 'accepted', ocrFrames: scan.frames });
    rec.language = report;
    writeFileSync(path.join(dir, 'recording.json'), JSON.stringify(rec, null, 2));
    rmSync(recDir, { recursive: true, force: true });
    renameSync(dir, recDir);
    save();
    log(`lang: take ${n} accepted (${scan.frames} frames read, no foreign text, no e-mail addresses; routes: ${report.routes.join(', ') || 'none needed'})`);
    return JSON.parse(readFileSync(path.join(recDir, 'recording.json'), 'utf8')) as Recording;
  }
  throw new LanguageGateError('unverifiable', '', `no clean take after ${max} attempts`);
}

function reject(dir: string, takesDir: string, n: number, reason: string) {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'REJECTED.txt'), `${reason}\nThis take is unusable: never send it to a model or use it in an edit.\n`);
  const dest = path.join(takesDir, `rejected-take-${n}`);
  rmSync(dest, { recursive: true, force: true });
  renameSync(dir, dest);
}

/** Near-white (loading / blank) stretches of a recording, in seconds. */
export function blankStretches(video: string): [number, number][] {
  const r = spawnSync(ffmpegPath as unknown as string, ['-hide_banner', '-i', video, '-vf', 'negate,blackdetect=d=0.4:pic_th=0.985:pix_th=0.06', '-an', '-f', 'null', '-'], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  return [...r.stderr.matchAll(/black_start:([\d.]+) black_end:([\d.]+)/g)].map((m) => [Number(m[1]), Number(m[2])] as [number, number]);
}
