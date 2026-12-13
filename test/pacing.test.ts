import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cueTime } from '../src/render/walk.ts';
import { syncCues } from '../src/script/walk.ts';
import { condense, expand, planClip, srcAt, timeMap } from '../remotion/walk.ts';
import { cutNarration, requiredSentences, sentenceAt, sentences, textSentences } from '../src/render/fit.ts';
import { frozenSpans, skippable, type Frames } from '../src/render/activity.ts';
import { PROBES } from '../src/record/probes.ts';
import type { Narration } from '../src/tts/index.ts';
import type { Recording } from '../src/record/types.ts';

const spoken = (text: string, wps = 3) => text.split(' ').map((w, i) => ({ w, start: i / wps, end: (i + 0.8) / wps }));

test('a cue with a slashed or dotted label matches the spoken word (Run/Pause, gpt-3.5-turbo)', () => {
  const words = spoken('At the top, click Run/Pause. The network starts training.');
  assert.equal(cueTime(words, 'click Run/Pause. The'), words[3].start);
  assert.equal(cueTime(words, 'Run/Pause'), words[4].start);
  const w2 = spoken('Now pick gpt-3.5-turbo from the list.');
  assert.equal(cueTime(w2, 'gpt-3.5-turbo'), w2[2].start);
  // Nothing like it said: no cue.
  assert.equal(cueTime(words, 'Show test data'), undefined);
});

test('script cues find a slashed control label in the narration', () => {
  const rec = { steps: [{ id: 'f3', ok: true, action: 'click', target: 'Run/Pause', note: 'Press run' }] } as unknown as Recording;
  const cues = syncCues(['f3'], {}, 'At the top bar, click Run/Pause. The network trains.', rec);
  assert.match(cues.f3, /Run\/Pause/);
  assert.notEqual(cueTime(spoken('At the top bar, click Run/Pause. The network trains.'), cues.f3), undefined);
});

test('repeated frames are cut from the time map, actions keep their place', () => {
  // 0-2 s action, 2-20 s nothing changes, 20-22 s the result appears.
  const skip: [number, number][] = [[3, 19.5]];
  const c = condense(skip);
  assert.equal(c.fwd(2), 2);
  assert.equal(c.fwd(20), 20 - 16.5);
  assert.equal(c.back(c.fwd(20)), 20);
  const clip = { from: 0, to: 22, events: [{ src: 1, kind: 'click' as const, box: { x: 10, y: 10, w: 20, h: 20 }, cue: 1.5 }], skip };
  const { pieces } = planClip(clip, 8);
  // Never shows a frame inside the cut stretch except its kept edges.
  for (let t = 0; t < 8; t += 0.05) {
    const s = srcAt(pieces, t);
    assert.ok(s <= 3.001 || s >= 19.499, `shows cut frame ${s} at ${t}`);
  }
  // The click still plays when the cue word is said (0.35 s before it).
  const click = pieces.find((p) => p.rate > 0 && 1 >= p.srcStart - 1e-6 && 1 <= p.srcStart + (p.outEnd - p.outStart) * p.rate + 1e-6)!;
  assert.ok(Math.abs(click.outStart + (1 - click.srcStart) / click.rate - 1.15) < 0.02);
  // The result (20-22 s) is reached within the scene.
  assert.ok(srcAt(pieces, 7.9) > 21);
  // Without a skip the map is unchanged.
  assert.deepEqual(expand(timeMap(0, 22, 8, []), condense([])), timeMap(0, 22, 8, []));
});

test('frozen stretches: a ticking counter is frozen, a page change is not; actions are protected', () => {
  const w = 40;
  const h = 20;
  const data: Uint8Array[] = [];
  for (let i = 0; i < 100; i++) {
    const f = new Uint8Array(w * h).fill(i < 50 ? 200 : 60); // the page changes at frame 50
    f[i % (w * h)] = 0; // one pixel ticking
    data.push(f);
  }
  const fr: Frames = { fps: 10, w, h, data, duration: 10 };
  const fz = frozenSpans(fr, 1.2, 0.01);
  assert.deepEqual(fz, [
    [0, 5],
    [5, 10],
  ]);
  const cut = skippable(fz, [[6, 7]]);
  assert.deepEqual(cut, [
    [0.8, 4.6],
    [7, 9.6],
  ]);
});

const nar = (text: string): Narration => {
  const words = spoken(text, 3).map((w, i, a) => ({ ...w, end: w.end, start: w.start + (a.slice(0, i).filter((x) => /[.!?]$/.test(x.w)).length * 0.5) }));
  const dur = words[words.length - 1].start + 1;
  return { id: 's4', out: 's4.wav', duration: dur, engine: 'test', words: words.map((w) => ({ ...w, end: w.start + 0.25 })), levels: new Array(Math.ceil(dur * 30)).fill(0.5) };
};

test('voice is cut only at sentence ends, keeping the action and its outcome', () => {
  const n = nar('At the top bar, click Run/Pause. In the middle, two hidden layers. Watch the network train as the lines thicken. It keeps going.');
  assert.equal(sentences(n.words).length, 4);
  const steps = [{ action: 'click' as const, target: 'Run/Pause', note: 'Press run: the network starts training and the lines change' }];
  const sents = textSentences('At the top bar, click Run/Pause. In the middle, two hidden layers. Watch the network train as the lines thicken. It keeps going.');
  const cueSent = sentenceAt(n.words, cueTime(n.words, 'click Run/Pause'));
  assert.equal(cueSent, 0);
  // The outcome ("network", "lines") is in sentence 3: three sentences must stay.
  assert.equal(requiredSentences(sents, steps, [cueSent]), 3);
  const c = cutNarration(n, 3)!;
  assert.equal(c.narration.words.length, n.words.length - 3);
  assert.ok(c.narration.words[c.narration.words.length - 1].w.endsWith('.'));
  // The cut is in the pause, before the next sentence's first word.
  assert.ok(c.cut < n.words[c.narration.words.length].start);
  assert.ok(c.cut > n.words[c.narration.words.length - 1].end);
  assert.equal(c.narration.levels.length, Math.ceil(c.narration.duration * 30));
  // A scene without actions keeps its first sentence.
  assert.equal(requiredSentences(['The output shows four regions.', 'Nice.'], [{ action: 'look' as const, target: 'Test loss', note: 'result' }], [undefined]), 1);
});

test('TensorFlow XOR check: separated corners and a low loss, not an exact value', () => {
  const p = PROBES['tf-xor'];
  const orange = [245, 147, 33];
  const blue = [8, 120, 190];
  const good = { tl: orange, tr: blue, bl: blue, br: orange, testLoss: 0.038, trainLoss: 0.02, epoch: 300 };
  assert.equal(p.problem(good), undefined);
  assert.match(p.problem({ ...good, testLoss: 0.2 }) ?? '', /above 0.08/);
  assert.match(p.problem({ ...good, tr: orange }) ?? '', /not separated/);
  assert.match(p.problem({ ...good, tl: [220, 225, 230] }) ?? '', /not separated/);
  // Settled = separated, low and no longer improving over a second.
  assert.equal(p.settled!(good, [{ t: 0, r: { ...good, testLoss: 0.2 } }, { t: 1.2, r: good }]), false);
  assert.equal(p.settled!(good, [{ t: 0, r: { ...good, testLoss: 0.04 } }, { t: 1.2, r: good }]), true);
});

test('tf spiral probes: stalled needs a high steady loss, learned needs a low one', async () => {
  const { PROBES } = await import('../src/record/probes.ts');
  const st = PROBES['tf-stalled'];
  assert.equal(st.problem({ testLoss: 0.45, epoch: 400 }), undefined);
  assert.match(st.problem({ testLoss: 0.1, epoch: 400 }) ?? '', /learned the spiral/);
  const h = [{ t: 0, r: { testLoss: 0.452, epoch: 300 } }, { t: 3.2, r: { testLoss: 0.448, epoch: 500 } }];
  assert.equal(st.settled!(h[1].r, h), true);
  const sp = PROBES['tf-spiral'];
  assert.equal(sp.problem({ testLoss: 0.06 }), undefined);
  assert.match(sp.problem({ testLoss: 0.3 }) ?? '', /above 0.15/);
});
