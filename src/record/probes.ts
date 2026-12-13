/**
 * Page probes: small read-only checks a recipe can run on the live page (no clicks, no typing).
 * A step can wait `until` a probe says the result is there (with a bounded timeout), and a library
 * entry can require a probe's verdict after a step (e.g. the four XOR regions are separated).
 */

export type ProbeResult = Record<string, unknown>;
export type Probe = {
  /** Expression evaluated in the page; returns a JSON-able object. */
  script: string;
  /** What is wrong with the result (undefined = the expected result is on screen). */
  problem: (r: ProbeResult) => string | undefined;
  /** Waiting: is the result there and no longer changing? `history` holds earlier readings (oldest first) with their time. */
  settled?: (r: ProbeResult, history: { t: number; r: ProbeResult }[]) => boolean;
  summary: (r: ProbeResult) => string;
};

type Rgb = [number, number, number];
const cls = (c: Rgb) => (c[0] > 200 && c[2] < 120 ? 'orange' : c[2] > 150 && c[0] < 120 ? 'blue' : 'mixed');

/** TensorFlow Playground with the Exclusive or data: the output's four corners and the test loss. */
const TF_XOR: Probe = {
  script: `(() => {
    const c = document.querySelector('#heatmap canvas');
    const num = (sel) => { const t = document.querySelector(sel)?.textContent ?? ''; const v = parseFloat(t.replace(/,/g, '')); return Number.isFinite(v) ? v : null; };
    if (!c) return { error: 'no output canvas' };
    const ctx = c.getContext('2d');
    const at = (fx, fy) => Array.from(ctx.getImageData(Math.floor(c.width * fx), Math.floor(c.height * fy), 1, 1).data.slice(0, 3));
    return { tl: at(0.2, 0.2), tr: at(0.8, 0.2), bl: at(0.2, 0.8), br: at(0.8, 0.8), testLoss: num('#loss-test'), trainLoss: num('#loss-train'), epoch: num('#iter-number') };
  })()`,
  problem: (r) => {
    if (r.error) return String(r.error);
    const [tl, tr, bl, br] = (['tl', 'tr', 'bl', 'br'] as const).map((k) => cls(r[k] as Rgb));
    // XOR: opposite corners share a class, neighbouring corners differ.
    if (!(tl !== 'mixed' && tr !== 'mixed' && tl === br && tr === bl && tl !== tr)) return `the four regions are not separated (corners ${tl}/${tr}/${bl}/${br})`;
    if (typeof r.testLoss !== 'number' || r.testLoss > 0.08) return `test loss ${r.testLoss ?? '?'} is above 0.08`;
    return undefined;
  },
  settled: (r, history) => {
    if (TF_XOR.problem(r)) return false;
    // No longer improving: the loss a second ago was within 0.005 of now.
    const now = history[history.length - 1]?.t ?? 0;
    const ago = [...history].reverse().find((h) => now - h.t >= 1);
    return !!ago && typeof ago.r.testLoss === 'number' && Math.abs((ago.r.testLoss as number) - (r.testLoss as number)) <= 0.005;
  },
  summary: (r) => `corners ${(['tl', 'tr', 'bl', 'br'] as const).map((k) => cls(r[k] as Rgb)).join('/')}, test loss ${r.testLoss}, training loss ${r.trainLoss}, epoch ${r.epoch}`,
};

/** The test loss a given number of seconds before the latest reading (undefined until there is one). */
function lossAgo(history: { t: number; r: ProbeResult }[], seconds: number): number | undefined {
  const now = history[history.length - 1]?.t ?? 0;
  const ago = [...history].reverse().find((h) => now - h.t >= seconds);
  return typeof ago?.r.testLoss === 'number' ? (ago.r.testLoss as number) : undefined;
}
const steady = (r: ProbeResult, history: { t: number; r: ProbeResult }[], seconds: number, within: number) => {
  const before = lossAgo(history, seconds);
  return before !== undefined && typeof r.testLoss === 'number' && Math.abs(before - (r.testLoss as number)) <= within;
};

/** TensorFlow Playground with the Circle data: the middle and the four corners get different colors. */
const TF_CIRCLE: Probe = {
  script: TF_XOR.script.replace('tl: at(0.2, 0.2), tr: at(0.8, 0.2), bl: at(0.2, 0.8), br: at(0.8, 0.8)', 'mid: at(0.5, 0.5), tl: at(0.08, 0.08), tr: at(0.92, 0.08), bl: at(0.08, 0.92), br: at(0.92, 0.92)'),
  problem: (r) => {
    if (r.error) return String(r.error);
    const mid = cls(r.mid as Rgb);
    const corners = (['tl', 'tr', 'bl', 'br'] as const).map((k) => cls(r[k] as Rgb));
    if (mid === 'mixed' || corners.some((c) => c === 'mixed' || c === mid)) return `the circle is not separated (middle ${mid}, corners ${corners.join('/')})`;
    if (typeof r.testLoss !== 'number' || r.testLoss > 0.05) return `test loss ${r.testLoss ?? '?'} is above 0.05`;
    return undefined;
  },
  settled: (r, history) => !TF_CIRCLE.problem(r) && steady(r, history, 1, 0.005),
  summary: (r) => `middle ${cls(r.mid as Rgb)}, corners ${(['tl', 'tr', 'bl', 'br'] as const).map((k) => cls(r[k] as Rgb)).join('/')}, test loss ${r.testLoss}, epoch ${r.epoch}`,
};

/** Spiral with only X1 and X2: the loss stops improving well above zero (the lesson needs it to fail). */
const TF_STALLED: Probe = {
  script: TF_XOR.script,
  problem: (r) => {
    if (r.error) return String(r.error);
    if (typeof r.testLoss !== 'number') return 'no test loss';
    if (r.testLoss < 0.25) return `test loss ${r.testLoss} is low: the network learned the spiral without help`;
    if (typeof r.epoch !== 'number' || r.epoch < 300) return `only ${r.epoch ?? 0} epochs`;
    return undefined;
  },
  // Stuck: three seconds without the loss moving by more than 0.01.
  settled: (r, history) => !TF_STALLED.problem(r) && steady(r, history, 3, 0.01),
  summary: (r) => `test loss ${r.testLoss}, training loss ${r.trainLoss}, epoch ${r.epoch}`,
};

/** Spiral with the sine inputs: the test loss falls to a low value and stays there. */
const TF_SPIRAL: Probe = {
  script: TF_XOR.script,
  problem: (r) => {
    if (r.error) return String(r.error);
    if (typeof r.testLoss !== 'number' || r.testLoss > 0.15) return `test loss ${r.testLoss ?? '?'} is above 0.15`;
    return undefined;
  },
  settled: (r, history) => !TF_SPIRAL.problem(r) && steady(r, history, 2, 0.01),
  summary: (r) => `test loss ${r.testLoss}, training loss ${r.trainLoss}, epoch ${r.epoch}`,
};

export const PROBES: Record<string, Probe> = { 'tf-xor': TF_XOR, 'tf-circle': TF_CIRCLE, 'tf-stalled': TF_STALLED, 'tf-spiral': TF_SPIRAL };
