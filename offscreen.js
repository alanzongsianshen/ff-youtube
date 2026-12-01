// Audio capture + speaker model. Offscreen docs only get chrome.runtime, so all I/O goes through sw.js.
import * as skipper from './skipper.js';

const { createSkipper, clusterVoices, concat, rms, SR, WIN, GATE } = skipper;
const normalize = skipper.normalize ?? ((v) => v);
const defaultVad = skipper.defaultVad ?? ((x) => (rms(x) >= GATE ? x : null));

const MODEL = 'Xenova/wavlm-base-plus-sv';
const VAD_MODEL = 'onnx-community/silero-vad';
const send = (m) =>
  Promise.resolve()
    .then(() => chrome.runtime.sendMessage({ to: 'sw', ...m }))
    .catch(() => {});

let session = null, hooks = null, activeSkipper = null, liveCfg = { style: 'jump', jump: 10 }; // hooks: begin/finish of a marked-range enrollment
const end = (text = 'stopped') => {
  session?.stop();
  session = null;
  activeSkipper = null;
  send({ type: 'stopped', text });
};

chrome?.runtime?.onMessage?.addListener((m, _sender, sendResponse) => {
  if (m?.to !== 'offscreen') return;
  if (m.cmd === 'ping') {
    sendResponse?.({ ok: true });
    return;
  }
  if (m.cmd === 'config') {
    liveCfg = { style: m.style, jump: m.jump };
    activeSkipper?.configure?.({
      targets: m.targets,
      threshold: m.threshold,
      burstMs: m.style === 'jump' || m.style === 'adaptive' ? 500 : 1500,
    });
    return;
  }
  if (m.cmd === 'begin' || m.cmd === 'finish') return hooks?.[m.cmd]();
  start(m).catch((e) => end(`error: ${e.message ?? e}`));
});

let modelP;
const loadModel = () => (modelP ??= (async () => {
  const { env, AutoProcessor, AutoModel, Tensor } = await import('./vendor/transformers.min.js');
  env.allowLocalModels = false;
  env.useWasmCache = false; // it would import the wasm factory from a blob: URL, which the CSP blocks
  Object.assign(env.backends.onnx.wasm, {
    numThreads: 1, // threaded wasm needs cross-origin isolation, which extension pages lack
    wasmPaths: {
      mjs: chrome.runtime.getURL('vendor/ort-wasm-simd-threaded.asyncify.mjs'),
      wasm: chrome.runtime.getURL('vendor/ort-wasm-simd-threaded.asyncify.wasm'),
    },
  });

  let lastPct = -1, lastEmit = 0;
  const progress_callback = (p) => {
    if (p?.status !== 'progress' || !Number.isFinite(p.progress)) return;
    const pct = Math.min(100, Math.max(0, Math.round(p.progress)));
    const now = Date.now();
    if (pct === lastPct || (pct < 100 && now - lastEmit < 150)) return;
    lastPct = pct;
    lastEmit = now;
    send({ type: 'status', text: `loading model (${pct}%)…` });
  };

  const processor = await AutoProcessor.from_pretrained(MODEL);
  let model = null, fastGpu = false;
  if (await navigator.gpu?.requestAdapter()) {
    try {
      model = await AutoModel.from_pretrained(MODEL, { device: 'webgpu', dtype: 'q8', progress_callback });
      const warm = (await model(await processor(new Float32Array(WIN)))).embeddings.data; // warm-up: some GPU failures only show on first run
      if (!warm?.length || !Array.prototype.every.call(warm, Number.isFinite)) {
        throw new Error('non-finite webgpu output');
      }
      fastGpu = true;
    } catch (e) {
      console.warn('webgpu failed, using wasm', e);
      model = null;
      fastGpu = false;
    }
  }
  model ??= await AutoModel.from_pretrained(MODEL, { dtype: 'q8', progress_callback });
  const embed = async (x) => (await model(await processor(x))).embeddings.data;

  let vad = defaultVad;
  try {
    const vadModel = await AutoModel.from_pretrained(VAD_MODEL, { dtype: 'fp32' });
    const sr = new Tensor('int64', new BigInt64Array([BigInt(SR)]), [1]);
    vad = async (x) => {
      try {
        let state = new Tensor('float32', new Float32Array(2 * 1 * 128), [2, 1, 128]);
        const voiced = [];
        let hangover = false;
        for (let i = 0; i + 512 <= x.length; i += 512) {
          const frame = x.subarray(i, i + 512);
          const input = new Tensor('float32', frame, [1, 512]);
          const out = await vadModel({ input, sr, state });
          state = out.stateN ?? out.state ?? state;
          const prob = out.output?.data?.[0] ?? 0;
          if (prob >= 0.45) {
            voiced.push(frame);
            hangover = true;
          } else if (hangover) {
            voiced.push(frame);
            hangover = false;
          }
        }
        return voiced.length * 512 >= 0.4 * SR ? concat(voiced) : null;
      } catch {
        return defaultVad(x);
      }
    };
  } catch (e) {
    console.warn('silero vad unavailable, using energy gate', e);
  }

  return { embed, vad, fastGpu };
})());

async function start({ cmd, streamId, tabId, targets, threshold, range, style, jump }) {
  session?.stop();
  activeSkipper = null;
  liveCfg = { style, jump };
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
  });
  // Capturing mutes the tab; play it back at the native rate so the user still hears it.
  const play = new AudioContext();
  play.createMediaStreamSource(stream).connect(play.destination);
  play.resume?.().catch(() => {});
  // Separate 16 kHz context for analysis; Chrome resamples the stream for us.
  const ctx = new AudioContext({ sampleRate: SR });
  ctx.resume?.().catch(() => {});
  await ctx.audioWorklet.addModule('worklet.js');
  const tap = new AudioWorkletNode(ctx, 'tap', { numberOfOutputs: 0, channelCount: 1, channelCountMode: 'explicit' });
  ctx.createMediaStreamSource(stream).connect(tap);

  let onChunk = null, stopped = false;
  tap.port.onmessage = (e) => onChunk?.(e.data);
  const release = () => {
    if (stopped) return;
    stopped = true;
    stream.getTracks().forEach((t) => t.stop());
    play.close();
    ctx.close();
  };
  stream.getAudioTracks()[0].onended = () => end(); // tab closed
  session = { stop: release };

  send({ type: 'status', text: 'loading model…' });
  const { embed, vad, fastGpu } = await loadModel();
  if (stopped) return;

  if (cmd === 'enroll') {
    // Capture is live: the content script seeks to the range start ('begin' once the seek lands),
    // plays at 1x, and sends 'finish' at the end mark or when the user pauses.
    const chunks = [];
    await new Promise((finish) => {
      hooks = { begin: () => (onChunk = (c) => chunks.push(c)), finish };
      send({ type: 'recording', tabId, range });
    });
    hooks = null;
    if (stopped) return;
    release();
    const x = concat(chunks), wins = [], vecs = [];
    for (let i = 0; i + WIN <= x.length; i += WIN) {
      const w = x.subarray(i, i + WIN);
      const speech = await vad(w);
      if (speech) {
        wins.push(w);
        vecs.push(normalize(await embed(speech)));
      }
    }
    if (!vecs.length) throw new Error('no speech captured');
    // Recording may hold several people: split into voices, the user picks one by ear in the popup.
    const voices = clusterVoices(vecs)
      .filter((c, _, all) => c.idx.length > 1 || all[0].idx.length === 1) // drop one-off windows (crosstalk, noise)
      .slice(0, 4)
      .map((c) => ({
        embedding: Array.from(normalize(c.sum)),
        ...(c.embeddings ? { embeddings: c.embeddings.map((e) => Array.from(normalize(e))) } : {}),
        seconds: (c.idx.length * WIN) / SR,
        clip: wavDataUrl(concat(c.idx.slice(0, 3).map((i) => wins[i]))),
      }));
    send({ type: 'enrolled', voices });
    return end(`found ${voices.length} voice(s), tick the one(s) to skip`);
  }

  const sk = createSkipper({
    embed,
    vad,
    targets,
    threshold,
    hop: (fastGpu ? 0.5 : 0.75) * SR,
    burstMs: style === 'jump' || style === 'adaptive' ? 500 : 1500, // jump/adaptive: let seek/burst settle before listening again
    ff: (on, streak) => send({ type: 'ff', tabId, on, style: liveCfg.style, jump: liveCfg.jump, streak }),
    onError: (e) => send({ type: 'status', text: `model error: ${e.message ?? e}` }),
    onScore: (s) => send({ type: 'status', text: s == null ? 'listening (quiet)' : `listening, score ${s.toFixed(2)}` }),
  });
  activeSkipper = sk;
  onChunk = (c) => sk.push(c);
  session = {
    stop() {
      activeSkipper = null;
      sk.stop();
      release();
    },
  };
}

// 16-bit mono PCM WAV as a data: URL, so the popup can play a voice sample.
export function wavDataUrl(x) {
  const v = new DataView(new ArrayBuffer(44 + x.length * 2));
  const str = (o, t) => [...t].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF'); v.setUint32(4, 36 + x.length * 2, true); str(8, 'WAVEfmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, SR, true); v.setUint32(28, SR * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, x.length * 2, true);
  x.forEach((s, i) => v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, s)) * 32767, true));
  let bin = '';
  for (const b of new Uint8Array(v.buffer)) bin += String.fromCharCode(b);
  return `data:audio/wav;base64,${btoa(bin)}`;
}
