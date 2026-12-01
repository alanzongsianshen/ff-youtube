import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

function createHarness() {
  let adShowing = false;
  let msgHandler = null;
  const sent = [];

  function makeVideo({ currentTime = 0, duration = 300, seekableEnd = null, playbackRate = 1, muted = false } = {}) {
    const listeners = new Map();
    let _time = currentTime;
    const v = {
      duration,
      playbackRate,
      muted,
      paused: false,
      seekable: seekableEnd == null
        ? { length: 0, end: () => { throw new RangeError('empty seekable'); } }
        : { length: 1, end: () => seekableEnd },
      get currentTime() { return _time; },
      set currentTime(val) {
        if (!Number.isFinite(val)) throw new TypeError(`non-finite currentTime: ${val}`);
        _time = val;
      },
      play() { this.paused = false; },
      pause() { this.paused = true; },
      addEventListener(type, fn, opts) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add({ fn, once: Boolean(opts?.once) });
      },
      removeEventListener(type, fn) {
        const set = listeners.get(type);
        if (!set) return;
        for (const entry of set) if (entry.fn === fn) set.delete(entry);
      },
      emit(type) {
        for (const entry of [...(listeners.get(type) ?? [])]) {
          if (entry.once) listeners.get(type).delete(entry);
          entry.fn();
        }
      },
    };
    return v;
  }

  let currentVideo = makeVideo();

  const context = {
    Number,
    Math,
    Boolean,
    document: {
      querySelector(sel) {
        if (sel === '.ad-showing') return adShowing ? {} : null;
        if (sel === 'video.html5-main-video' || sel === 'video') return currentVideo;
        return null;
      },
      addEventListener() {},
    },
    chrome: {
      runtime: {
        onMessage: { addListener(fn) { msgHandler = fn; } },
        sendMessage(msg) { sent.push(msg); },
      },
    },
  };

  const code = readFileSync(new URL('../content.js', import.meta.url), 'utf8');
  new vm.Script(code, { filename: 'content.js' }).runInNewContext(context);

  const send = (msg) => {
    let replyVal;
    msgHandler(msg, {}, (val) => { replyVal = val; });
    return replyVal;
  };

  return {
    send,
    sent,
    makeVideo,
    setVideo(v) { currentVideo = v; },
    setAd(on) { adShowing = on; },
  };
}

// 1. Standard VOD jump
{
  const h = createHarness();
  const v = h.makeVideo({ currentTime: 40, duration: 300 });
  h.setVideo(v);
  h.send({ type: 'ff', on: true, style: 'jump', jump: 10 });
  assert.equal(v.currentTime, 50, 'standard VOD jump advances by step');
}

// 2. Clamped near-end jump & no backward seek
{
  const h = createHarness();
  const v = h.makeVideo({ currentTime: 295, duration: 300 });
  h.setVideo(v);
  h.send({ type: 'ff', on: true, style: 'jump', jump: 10 });
  assert.equal(v.currentTime, 299, 'jump clamps to duration - 1');

  v.currentTime = 299.5;
  h.send({ type: 'ff', on: true, style: 'jump', jump: 10 });
  assert.equal(v.currentTime, 299.5, 'near end does not seek backward');
}

// 3. Non-finite duration (live streams & unready media)
{
  const h = createHarness();

  const liveEdge = h.makeVideo({ currentTime: 1000, duration: Infinity, seekableEnd: 1000.5 });
  h.setVideo(liveEdge);
  h.send({ type: 'ff', on: true, style: 'jump', jump: 10 });
  assert.equal(liveEdge.currentTime, 1000, 'live edge does not throw or seek backward');

  const liveDvr = h.makeVideo({ currentTime: 940, duration: Infinity, seekableEnd: 1000 });
  h.setVideo(liveDvr);
  h.send({ type: 'ff', on: true, style: 'jump', jump: 10 });
  assert.equal(liveDvr.currentTime, 950, 'DVR live stream seeks forward using seekable end');

  const unready = h.makeVideo({ currentTime: 0, duration: NaN });
  h.setVideo(unready);
  h.send({ type: 'ff', on: true, style: 'jump', jump: 10 });
  assert.equal(unready.currentTime, 0, 'unready video does not throw or assign non-finite time');
}

// 4. Ad guard (.ad-showing)
{
  const h = createHarness();
  const v = h.makeVideo({ currentTime: 40, duration: 300, playbackRate: 1.25, muted: false });
  h.setVideo(v);

  // Jump blocked during ad
  h.setAd(true);
  h.send({ type: 'ff', on: true, style: 'jump', jump: 10 });
  assert.equal(v.currentTime, 40, 'jump is ignored during an ad');

  // time and record blocked during ad
  assert.equal(h.send({ type: 'time' }), undefined, 'time returns undefined during an ad');
  assert.equal(h.send({ type: 'record', start: 10, end: 20 }), false, 'record rejects during an ad');

  // Active fast-forward burst restores user rate/mute if an ad starts
  h.setAd(false);
  h.send({ type: 'ff', on: true, style: 'fast' });
  assert.equal(v.playbackRate, 16);
  assert.equal(v.muted, true);
  h.setAd(true);
  h.send({ type: 'ff', on: true, style: 'fast' });
  assert.equal(v.playbackRate, 1.25, 'rate restored when ad appears during ff');
  assert.equal(v.muted, false, 'mute restored when ad appears during ff');

  // Mid-roll ad during active recording ends recording cleanly
  h.setAd(false);
  assert.equal(h.send({ type: 'record', start: 10, end: 30 }), true);
  v.emit('seeked');
  assert.deepEqual(h.sent.at(-1), { to: 'sw', type: 'rangeStarted' });
  h.setAd(true);
  v.emit('timeupdate');
  assert.equal(v.paused, true, 'mid-roll ad stops recording playback');
  assert.deepEqual(h.sent.at(-1), { to: 'sw', type: 'rangeDone' });
}

console.log('content test ok');
