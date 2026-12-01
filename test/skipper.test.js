import assert from 'node:assert';
import fs from 'node:fs';
import vm from 'node:vm';
import {
  SR, WIN, HOP, GATE,
  cos, normalize, concat, voiceEmbeddings, activeTargets, defaultVad,
  clusterVoices, tick, mergeVoices, createSkipper,
} from '../skipper.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const loud = (v, n = WIN) => new Float32Array(n).fill(v); // v encodes the "speaker" for the fake embed
const quiet = (n = WIN) => new Float32Array(n);

// --- Existing non-overlapping skipper tests (hop: WIN) ---
const log = [];
let embeds = 0, fail = false, errors = 0;
const sk = createSkipper({
  embed: async (x) => { if (fail) { fail = false; throw new Error('gpu lost'); } embeds++; return x[0] > 0 ? [1, 0] : [0, 1]; },
  targets: [[1, 0]],
  threshold: 0.85,
  hop: WIN,
  ff: (on) => log.push(on),
  onError: () => errors++,
  burstMs: 30,
});

await sk.push(quiet());
assert.equal(embeds, 0, 'silence must not run the model');

fail = true;
await sk.push(loud(-0.5));
assert.equal(errors, 1, 'embed error is reported');

await sk.push(loud(-0.5));
assert.deepEqual(log, [], 'other speaker must not fast-forward');

await sk.push(loud(0.5));
assert.deepEqual(log, [true], 'target speaker starts a burst');

await sk.push(loud(0.5));
assert.equal(embeds, 2, 'audio during a burst is dropped');

await sleep(50);
assert.deepEqual(log, [true, false], 'burst ends and restores playback');

await sk.push(loud(0.5));
sk.stop();
assert.deepEqual(log, [true, false, true, false], 'stop mid-burst restores playback');

const multi = [];
const sk2 = createSkipper({
  embed: async (x) => (x[0] > 0 ? [1, 0] : [0, 1]),
  targets: [[1, 0], [0, 1]],
  threshold: 0.85,
  hop: WIN,
  ff: (on) => multi.push(on),
  burstMs: 0,
});
await sk2.push(loud(-0.5));
assert.deepEqual(multi, [true], 'any of several target voices starts a burst');
sk2.stop();

// --- Clustering & tick tests ---
const noisy = (base) => base.map((x) => x + (Math.random() - 0.5) * 0.4);
const vs = [[1, 0, 0], [0, 1, 0], [1, 0, 0], [1, 0, 0], [0, 1, 0]].map(noisy);
const cs = clusterVoices(vs);
assert.deepEqual(cs.map((c) => c.idx), [[0, 2, 3], [1, 4]], 'two voices, biggest first');

const vs3 = [{ id: 1, skip: true }, { id: 2, skip: false }];
const ticked = (v) => v.filter((x) => x.skip).map((x) => x.id);
assert.deepEqual(ticked(tick(vs3, 2, true, false)), [2], 'single mode: ticking one unticks the rest');
assert.deepEqual(ticked(tick(vs3, 2, true, true)), [1, 2], 'multi mode keeps other ticks');
assert.deepEqual(ticked(tick(vs3, 1, false, true)), [], 'untick');

// --- Sliding window with hop = WIN / 2 ---
assert.equal(HOP, 0.75 * SR, 'default HOP is 0.75s');
let hopEmbeds = 0;
const skHop = createSkipper({
  embed: async () => { hopEmbeds++; return [0, 1]; },
  targets: [[1, 0]],
  threshold: 0.85,
  hop: WIN / 2,
  ff: () => {},
});
await skHop.push(loud(-0.5, WIN / 2));
assert.equal(hopEmbeds, 0, 'no embed before WIN samples');
await skHop.push(loud(-0.5, WIN / 2));
assert.equal(hopEmbeds, 1, 'first embed at WIN total samples');
await skHop.push(loud(-0.5, WIN / 2));
assert.equal(hopEmbeds, 2, 'second embed after 0.5 * WIN more samples (1.5 * WIN total)');
skHop.stop();

// --- Streak incrementing and resetting on non-match / quiet ---
const streakEvents = [];
const streakScores = [];
const skStreak = createSkipper({
  embed: async (x) => (x[0] > 0 ? [1, 0] : [0, 1]),
  targets: [[1, 0]],
  threshold: 0.85,
  hop: WIN,
  burstMs: 20,
  ff: (on, streak) => streakEvents.push([on, streak]),
  onScore: (s) => streakScores.push(s),
});
await skStreak.push(loud(0.5));
await sleep(35);
await skStreak.push(loud(0.5));
await sleep(35);
await skStreak.push(loud(-0.5)); // non-match resets streak to 0
await skStreak.push(loud(0.5));
await sleep(35);
await skStreak.push(quiet()); // quiet window resets streak to 0
await skStreak.push(loud(0.5));
await sleep(35);
skStreak.stop();
assert.deepEqual(streakEvents, [
  [true, 1], [false, 1],
  [true, 2], [false, 2],
  [true, 1], [false, 1],
  [true, 1], [false, 1],
], 'streak increments on consecutive matches and resets on non-match or silence');
assert.equal(streakScores.at(-2), null, 'quiet window emits null score');

// --- Live configure({ threshold, targets }) & stopping active burst when targets become [] ---
const cfgEvents = [];
let cfgEmbeds = 0;
const skCfg = createSkipper({
  embed: async (x) => {
    cfgEmbeds++;
    return x[0] > 0 ? [0.9, Math.sqrt(1 - 0.81)] : [0, 1];
  },
  targets: [[1, 0]],
  threshold: 0.99,
  hop: WIN,
  burstMs: 50,
  ff: (on, streak) => cfgEvents.push([on, streak]),
});
await skCfg.push(loud(0.5)); // cos = 0.9 < 0.99
assert.deepEqual(cfgEvents, [], 'high threshold prevents burst');
skCfg.configure({ threshold: 0.85, hop: undefined }); // undefined keys ignored
await skCfg.push(loud(0.5)); // cos = 0.9 >= 0.85
assert.deepEqual(cfgEvents, [[true, 1]], 'lowered threshold triggers burst');
skCfg.configure({ targets: [] });
assert.deepEqual(cfgEvents, [[true, 1], [false, 0]], 'clearing targets stops active burst immediately');
await sleep(70);
assert.deepEqual(cfgEvents, [[true, 1], [false, 0]], 'cancelled timer does not fire later');
const beforeEmpty = cfgEmbeds;
await skCfg.push(loud(0.5));
assert.equal(cfgEmbeds, beforeEmpty, 'empty targets drops buffered hop without calling embed');
skCfg.configure({ targets: [[0, 1]] });
await skCfg.push(loud(-0.5));
assert.deepEqual(cfgEvents, [[true, 1], [false, 0], [true, 1]], 'new targets resume detection');
skCfg.stop();

// --- Custom async VAD vs defaultVad partial-window speech ---
assert.equal(defaultVad(quiet()), null, 'defaultVad returns null for silence');
const partial = new Float32Array(WIN);
for (let i = 0; i < 14 * 512; i++) partial[i] = 0.008; // rms < GATE (0.01) overall, >= 0.006 per frame, >= 0.4s
const vadOut = defaultVad(partial);
assert.ok(vadOut instanceof Float32Array, 'defaultVad returns Float32Array for partial-window speech');
assert.equal(vadOut.length, 14 * 512, 'defaultVad collects only voiced 512-sample frames');

const tooShort = new Float32Array(WIN);
for (let i = 0; i < 10 * 512; i++) tooShort[i] = 0.008; // 5120 < 0.4 * SR (6400)
assert.equal(defaultVad(tooShort), null, 'defaultVad rejects < 0.4s of voiced frames');

const vadLengths = [];
const vadEvents = [];
const skVad = createSkipper({
  vad: async (x) => (x[0] > 0 ? x.subarray(0, 1024) : null),
  embed: async (x) => { vadLengths.push(x.length); return [1, 0]; },
  targets: [[1, 0]],
  threshold: 0.85,
  hop: WIN,
  burstMs: 20,
  ff: (on) => vadEvents.push(on),
});
await skVad.push(loud(-0.5));
assert.equal(vadLengths.length, 0, 'custom async vad filters out non-speech');
await skVad.push(loud(0.5));
assert.deepEqual(vadLengths, [1024], 'embed receives voiced slice from custom async vad');
assert.deepEqual(vadEvents, [true], 'custom vad match starts burst');
skVad.stop();

// --- normalize, zero-norm cos, clusterVoices order-independence, mergeVoices, activeTargets ---
assert.equal(cos([0, 0, 0], [1, 0, 0]), 0, 'cos guards zero-norm vector');
assert.equal(cos([0, 0], [0, 0]), 0, 'cos guards both zero-norm vectors');
const nZero = normalize([0, 0, 0]);
assert.ok(nZero instanceof Float64Array, 'normalize returns Float64Array');
assert.deepEqual([...nZero], [0, 0, 0], 'normalize of zero vector is all zeros');
const nUnit = normalize([3, 4]);
assert.ok(Math.abs(nUnit[0] - 0.6) < 1e-12 && Math.abs(nUnit[1] - 0.8) < 1e-12, 'normalize scales to unit length');

assert.deepEqual(clusterVoices([]), [], 'clusterVoices handles empty input');
const baseVecs = [
  [3, 0.1, 0],
  [0, 5, 0.1],
  [2, 0.05, 0],
  [0, 4, 0.08],
  [6, 0.2, 0],
];
const clA = clusterVoices(baseVecs);
assert.equal(clA.length, 2, 'two clusters formed');
for (const c of clA) {
  const norm = Math.hypot(...c.sum);
  assert.ok(Math.abs(norm - 1) < 1e-12, 'cluster sum is L2-normalized');
}
const perm = [3, 4, 1, 0, 2];
const clB = clusterVoices(perm.map((i) => baseVecs[i]));
assert.deepEqual(
  clB.map((c) => c.idx.map((p) => perm[p]).sort((a, b) => a - b)),
  clA.map((c) => c.idx),
  'agglomerative clustering is order-independent',
);

const voicesList = [
  { id: 1, embeddings: [[1, 0]], embedding: [1, 0], seconds: 1.5, skip: false },
  { id: 2, embedding: [0, 1], seconds: 2.05, skip: true },
  { id: 3, embeddings: [[0, 0, 1]], embedding: [0, 0, 1], seconds: 3.0, skip: true },
];
assert.equal(mergeVoices(voicesList, 1, 1), voicesList, 'mergeVoices no-op on same id');
assert.equal(mergeVoices(voicesList, 99, 1), voicesList, 'mergeVoices no-op on missing id');
assert.deepEqual(voiceEmbeddings(voicesList[1]), [[0, 1]], 'voiceEmbeddings supports legacy single embedding');
assert.deepEqual(activeTargets(voicesList), [[0, 1], [0, 0, 1]], 'activeTargets collects skipped embeddings');

const mergedMulti = mergeVoices(voicesList, 2, 1, true);
assert.equal(mergedMulti.length, 2, 'merged voice removes fromId');
assert.deepEqual(mergedMulti[0].embeddings, [[1, 0], [0, 1]], 'merged voice combines embeddings');
assert.deepEqual(mergedMulti[0].embedding, [1, 0], 'merged voice keeps first embedding');
assert.equal(mergedMulti[0].seconds, 3.6, 'merged voice sums seconds rounded to 0.1');
assert.equal(mergedMulti[0].skip, true, 'merged voice inherits skip=true');
assert.equal(mergedMulti[1].skip, true, 'multi=true keeps other skipped voices');

const mergedSingle = mergeVoices(voicesList, 2, 1, false);
assert.equal(mergedSingle[0].skip, true, 'single mode keeps merged target skipped');
assert.equal(mergedSingle[1].skip, false, 'single mode unticks other voices');
assert.deepEqual(activeTargets(mergedSingle), [[1, 0], [0, 1]], 'activeTargets reflects merged embeddings');

// --- worklet.js batching 128-sample inputs into 2048-sample transferred buffers ---
const posted = [];
let TapProcessor;
class MockAudioWorkletProcessor {
  constructor() {
    this.port = { postMessage: (data, transfer) => posted.push({ data, transfer }) };
  }
}
const workletCode = fs.readFileSync(new URL('../worklet.js', import.meta.url), 'utf8');
vm.runInNewContext(workletCode, {
  AudioWorkletProcessor: MockAudioWorkletProcessor,
  registerProcessor: (name, cls) => { assert.equal(name, 'tap'); TapProcessor = cls; },
  Float32Array,
});
const proc = new TapProcessor();
let seq = 0;
const makeFrame = (n) => {
  const f = new Float32Array(n);
  for (let i = 0; i < n; i++) f[i] = seq++;
  return f;
};
// 20 frames of 128 samples = 2560 -> 1 chunk of 2048, 512 buffered
for (let k = 0; k < 20; k++) assert.equal(proc.process([[makeFrame(128)]]), true);
assert.equal(posted.length, 1, '16x128 samples emit 1st 2048-sample chunk');
// Arbitrary 4000-sample frame -> total 6560 -> emits chunks 2 and 3 (6144 total), 416 buffered
assert.equal(proc.process([[makeFrame(4000)]]), true);
assert.equal(posted.length, 3, 'overflow samples across chunk boundary emit additional chunks without loss');
assert.notEqual(posted[0].data.buffer, posted[1].data.buffer, 'fresh Float32Array allocated after transfer');
for (let c = 0; c < posted.length; c++) {
  const { data, transfer } = posted[c];
  assert.ok(data instanceof Float32Array && data.length === 2048, 'chunk is Float32Array(2048)');
  assert.deepEqual(transfer, [data.buffer], 'chunk ArrayBuffer is transferred');
  for (let i = 0; i < 2048; i++) assert.equal(data[i], c * 2048 + i, 'sequential sample preserved');
}

// --- Slow embed: backlog is dropped, the newest window is judged ---
const seen = [];
let release;
const skSlow = createSkipper({
  vad: async (x) => x,
  embed: (x) => { seen.push([x[0], x.length]); return new Promise((r) => (release = () => r([0, 1]))); },
  targets: [[1, 0]], threshold: 0.85, ff: () => {},
});
const p1 = skSlow.push(loud(0.1)); // model busy from here
await sleep(0);
await skSlow.push(loud(0.2));
await skSlow.push(loud(0.3));
release(); await p1;
const p2 = skSlow.push(loud(0.4)); // 0.2, 0.3, 0.4 queued
await sleep(0);
release(); await p2;
assert.deepEqual(seen, [[Math.fround(0.1), WIN], [Math.fround(0.4), WIN]], 'after a slow embed the newest window is judged, not the backlog');
skSlow.stop();

console.log('skipper test ok');
