// Pure detection logic, shared by offscreen.js and the Node test.
export const SR = 16000;
export const WIN = 1.5 * SR;
export const HOP = 0.75 * SR;
// ponytail: RMS energy gate stands in for VAD; swap in Silero VAD if music keeps triggering embeds.
export const GATE = 0.01;

export const rms = (x) => (x.length ? Math.sqrt(x.reduce((s, v) => s + v * v, 0) / x.length) : 0);

export function cos(a, b) {
  let d = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? d / Math.sqrt(na * nb) : 0;
}

export function normalize(v) {
  const out = new Float64Array(v.length);
  let n2 = 0;
  for (let i = 0; i < v.length; i++) n2 += v[i] * v[i];
  if (!n2) return out;
  const n = Math.sqrt(n2);
  for (let i = 0; i < v.length; i++) out[i] = v[i] / n;
  return out;
}

export function concat(chunks) {
  const out = new Float32Array(chunks.reduce((n, c) => n + c.length, 0));
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

export const voiceEmbeddings = (v) => (
  Array.isArray(v?.embeddings) && v.embeddings.length ? v.embeddings : v?.embedding ? [v.embedding] : []
);

export const activeTargets = (voices) => voices.filter((v) => v.skip).flatMap(voiceEmbeddings);

export function defaultVad(x) {
  if (!x || !x.length) return null;
  if (rms(x) >= GATE) return x;
  const voiced = [];
  for (let i = 0; i + 512 <= x.length; i += 512) {
    const frame = x.subarray ? x.subarray(i, i + 512) : x.slice(i, i + 512);
    if (rms(frame) >= GATE * 0.6) voiced.push(frame);
  }
  return voiced.length * 512 >= 0.4 * SR ? concat(voiced) : null;
}

// Groups 1.5s window embeddings into voices. Windows of one voice scored 0.83-0.98, different voices 0.45-0.76.
export const SAME_VOICE = 0.8;
export function clusterVoices(vecs) {
  if (!vecs.length) return [];
  const cs = vecs.map((v, i) => ({ sum: normalize(v), idx: [i] }));
  while (cs.length > 1) {
    let bi = -1, bj = -1, best = SAME_VOICE;
    for (let i = 0; i < cs.length; i++) {
      for (let j = i + 1; j < cs.length; j++) {
        const s = cos(cs[i].sum, cs[j].sum);
        if (s >= best) { best = s; bi = i; bj = j; }
      }
    }
    if (bi < 0) break;
    const a = cs[bi], b = cs[bj];
    for (let k = 0; k < a.sum.length; k++) a.sum[k] += b.sum[k];
    a.idx = [...a.idx, ...b.idx].sort((x, y) => x - y);
    cs.splice(bj, 1);
  }
  for (const c of cs) c.sum = normalize(c.sum);
  return cs.sort((a, b) => (b.idx.length - a.idx.length) || (a.idx[0] - b.idx[0]));
}

// Ticks voice `id` on/off. Ticks are exclusive unless multi-voice mode is on.
export const tick = (voices, id, on, multi) => voices.map((v) => ({ ...v, skip: v.id === id ? on : multi && v.skip }));

export function mergeVoices(voices, fromId, toId, multi = true) {
  if (fromId === toId) return voices;
  const from = voices.find((v) => v.id === fromId);
  const to = voices.find((v) => v.id === toId);
  if (!from || !to) return voices;
  const embeddings = [...voiceEmbeddings(to), ...voiceEmbeddings(from)];
  const skip = Boolean(to.skip || from.skip);
  let next = voices
    .filter((v) => v.id !== fromId)
    .map((v) => (v.id === toId ? {
      ...v,
      embeddings,
      embedding: embeddings[0],
      seconds: Math.round((to.seconds + from.seconds) * 10) / 10,
      skip,
    } : v));
  if (!multi && skip) next = tick(next, toId, true, false);
  return next;
}

// Burst/probe loop: fast-forwarding mutes the tab, so the detector is deaf during a burst.
// On match: ff(true, streak) for burstMs, then ff(false, streak) and listen to a fresh window at 1x before deciding again.
// targets: one embedding per voice to skip; the closest one decides.
export function createSkipper({ embed, vad = defaultVad, targets = [], threshold = 0.85, hop = HOP, burstMs = 1500, ff, onScore = () => {}, onError = () => {} }) {
  let chunks = [], len = 0, bursting = false, busy = false, stopped = false, streak = 0, timer;
  return {
    async push(chunk) {
      if (bursting || stopped) return; // burst audio is muted/garbled, drop it
      chunks.push(chunk); len += chunk.length;
      if (busy || len < WIN) return;
      const full = concat(chunks);
      // Audio queued during a slow embed is stale: judge the newest window and keep only the overlap
      // the next hop needs, so lag and memory stay bounded when inference is slower than one hop.
      const x = full.subarray(-WIN);
      const step = Math.max(1, Math.min(hop, WIN));
      const rem = full.subarray(full.length - WIN + step);
      chunks = rem.length ? [rem] : [];
      len = rem.length;
      if (!targets.length) { streak = 0; return; }
      busy = true;
      let score;
      try {
        const voiced = await vad(x);
        if (stopped) return;
        if (!voiced) { streak = 0; return onScore(null); }
        const e = await embed(voiced);
        if (stopped) return;
        if (!targets.length) { streak = 0; return; }
        score = Math.max(...targets.map((t) => cos(e, t)));
      } catch (e) {
        streak = 0;
        return onError(e);
      } finally {
        busy = false;
      }
      if (stopped) return;
      onScore(score);
      if (score < threshold) { streak = 0; return; }
      streak++;
      bursting = true;
      chunks = [];
      len = 0;
      ff(true, streak);
      timer = setTimeout(() => {
        bursting = false;
        chunks = [];
        len = 0;
        ff(false, streak);
      }, burstMs);
    },
    configure(patch = {}) {
      if (patch.targets !== undefined) targets = patch.targets;
      if (patch.threshold !== undefined) threshold = patch.threshold;
      if (patch.hop !== undefined) hop = patch.hop;
      if (patch.burstMs !== undefined) burstMs = patch.burstMs;
      if (patch.vad !== undefined) vad = patch.vad;
      if (patch.targets && !patch.targets.length) {
        streak = 0;
        if (bursting) {
          clearTimeout(timer);
          timer = null;
          bursting = false;
          chunks = [];
          len = 0;
          ff(false, 0);
        }
      }
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      timer = null;
      chunks = [];
      len = 0;
      if (bursting) {
        bursting = false;
        ff(false, streak);
      }
    },
  };
}
