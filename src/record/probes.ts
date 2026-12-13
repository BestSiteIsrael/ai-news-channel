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

export const PROBES: Record<string, Probe> = { 'tf-xor': TF_XOR };
