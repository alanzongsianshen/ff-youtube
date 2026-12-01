import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

function createHarness(opts = {}) {
  const location = 'location' in opts
    ? opts.location
    : { href: 'https://www.youtube.com/watch?v=abc123', pathname: '/watch' };
  const withDom = opts.withDom ?? true;
  let adShowing = false;
  let msgHandler = null;
  const sent = [];
  const elementsById = new Map();
  const timers = [];
  let nextTimerId = 1;
  const playerHost = {
    children: [],
    appendChild(el) {
      this.children.push(el);
      if (el.id) elementsById.set(el.id, el);
    },
  };

  function makeVideo({ currentTime = 0, duration = 300, seekableEnd = null, playbackRate = 1, muted = false, playImpl = null } = {}) {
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
      play() {
        if (playImpl) return playImpl.call(this);
        this.paused = false;
      },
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

  const documentMock = {
    querySelector(sel) {
      if (sel === '.ad-showing') return adShowing ? {} : null;
      if (sel === 'video.html5-main-video' || sel === 'video') return currentVideo;
      if (withDom && sel === '#movie_player, .html5-video-player') return playerHost;
      return null;
    },
    addEventListener() {},
  };
  if (withDom) {
    documentMock.body = playerHost;
    documentMock.getElementById = (id) => elementsById.get(id) ?? null;
    documentMock.createElement = (tag) => ({
      tagName: tag.toUpperCase(),
      id: '',
      textContent: '',
      style: { cssText: '', opacity: '' },
    });
  }

  const context = {
    Number,
    Math,
    Boolean,
    URL,
    decodeURIComponent,
    location,
    setTimeout(fn, ms) {
      const id = nextTimerId++;
      timers.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimeout(id) {
      const t = timers.find((entry) => entry.id === id);
      if (t) t.cleared = true;
    },
    document: documentMock,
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
    playerHost,
    timers,
    getHud: () => elementsById.get('hush-skip-hud') ?? null,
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
  assert.equal(h.send({ type: 'time' }), null, 'time returns null during an ad');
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

// 5. time payload: { time, videoId, duration } and URL variants / null cases
{
  const h = createHarness({ location: { href: 'https://www.youtube.com/watch?v=vid42&t=12s', pathname: '/watch' } });
  h.setVideo(h.makeVideo({ currentTime: 12.5, duration: 180 }));
  assert.deepEqual(h.send({ type: 'time' }), { time: 12.5, videoId: 'vid42', duration: 180 });

  h.setVideo(h.makeVideo({ currentTime: 15, duration: Infinity }));
  assert.deepEqual(h.send({ type: 'time' }), { time: 15, videoId: 'vid42', duration: null });

  h.setVideo(h.makeVideo({ currentTime: NaN, duration: 180 }));
  assert.equal(h.send({ type: 'time' }), null);

  const hShorts = createHarness({ location: { href: 'https://www.youtube.com/shorts/short99', pathname: '/shorts/short99' } });
  hShorts.setVideo(hShorts.makeVideo({ currentTime: 2, duration: 30 }));
  assert.equal(hShorts.send({ type: 'time' }).videoId, 'short99');

  const hLive = createHarness({ location: { href: 'https://www.youtube.com/live/live77', pathname: '/live/live77' } });
  hLive.setVideo(hLive.makeVideo({ currentTime: 5, duration: Infinity }));
  assert.equal(hLive.send({ type: 'time' }).videoId, 'live77');

  const hEmbed = createHarness({ location: { href: 'https://www.youtube.com/embed/emb11', pathname: '/embed/emb11' } });
  hEmbed.setVideo(hEmbed.makeVideo({ currentTime: 5, duration: 60 }));
  assert.equal(hEmbed.send({ type: 'time' }).videoId, 'emb11');

  const hNoLoc = createHarness({ location: undefined, withDom: false });
  hNoLoc.setVideo(hNoLoc.makeVideo({ currentTime: 3, duration: 90 }));
  assert.deepEqual(hNoLoc.send({ type: 'time' }), { time: 3, videoId: null, duration: 90 });
}

// 6. Adaptive jump scaling across streak = 1, 2, 3
{
  const h = createHarness();
  const v = h.makeVideo({ currentTime: 10, duration: 300 });
  h.setVideo(v);

  h.send({ type: 'ff', on: true, style: 'adaptive', jump: 10, streak: 1 });
  assert.equal(v.currentTime, 14, 'streak 1 jumps 4s when jump=10');
  assert.equal(h.getHud().textContent, 'Hush Skip · +4s');

  h.send({ type: 'ff', on: true, style: 'adaptive', jump: 10, streak: 2 });
  assert.equal(v.currentTime, 21, 'streak 2 jumps 7s when jump=10');
  assert.equal(h.getHud().textContent, 'Hush Skip · +7s');

  h.send({ type: 'ff', on: true, style: 'adaptive', jump: 10, streak: 3 });
  assert.equal(v.currentTime, 31, 'streak 3 jumps 10s when jump=10');
  assert.equal(h.getHud().textContent, 'Hush Skip · +10s');
}

// 7. Record near end rejected and play() promise rejection handled cleanly
{
  const h = createHarness();
  const v = h.makeVideo({ currentTime: 0, duration: 100 });
  h.setVideo(v);
  assert.equal(h.send({ type: 'record', start: 99.5, end: 100 }), false, 'record rejects when start >= duration - 0.5');
  assert.equal(h.send({ type: 'record', start: 99.6, end: 100 }), false, 'record rejects past duration - 0.5');

  const blocked = h.makeVideo({
    currentTime: 5,
    duration: 100,
    playbackRate: 1.5,
    muted: true,
    playImpl() {
      this.paused = false;
      return Promise.reject(new Error('NotAllowedError'));
    },
  });
  h.setVideo(blocked);
  assert.equal(h.send({ type: 'record', start: 10, end: 20 }), true);
  assert.equal(blocked.playbackRate, 1);
  assert.equal(blocked.muted, false);
  blocked.emit('seeked');
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(blocked.paused, true, 'failed play restores paused=true');
  assert.equal(blocked.playbackRate, 1.5, 'failed play restores playbackRate');
  assert.equal(blocked.muted, true, 'failed play restores muted');
  assert.deepEqual(h.sent.at(-1), { to: 'sw', type: 'stopped', text: 'error: playback blocked' });
}

// 8. HUD toast creation, reuse, text updates, fade timer, and minimal DOM guard
{
  const h = createHarness();
  const v = h.makeVideo({ currentTime: 20, duration: 300 });
  h.setVideo(v);

  assert.equal(h.send({ type: 'toast', text: 'Ready' }), true);
  const hud = h.getHud();
  assert.ok(hud, 'HUD element created');
  assert.equal(hud.id, 'hush-skip-hud');
  assert.equal(hud.textContent, 'Ready');
  assert.equal(hud.style.opacity, '1');
  assert.equal(h.playerHost.children.length, 1);
  assert.equal(h.timers.length, 1);
  assert.equal(h.timers[0].ms, 1600);

  h.send({ type: 'ff', on: true, style: 'fast8' });
  assert.equal(h.playerHost.children.length, 1, 'HUD element is reused');
  assert.equal(hud.textContent, 'Hush Skip · 8×');
  assert.equal(h.timers[0].cleared, true, 'prior fade timer cleared');
  assert.equal(h.timers[1].ms, 1600);

  h.send({ type: 'ff', on: true, style: 'fast' });
  assert.equal(hud.textContent, 'Hush Skip · 16×');
  assert.equal(h.timers[1].cleared, true);
  h.timers[2].fn();
  assert.equal(hud.style.opacity, '0', 'HUD fades out after 1600ms');

  h.send({ type: 'toast', text: 'Back' });
  assert.equal(hud.style.opacity, '1', 'HUD opacity resets on reuse');
  assert.equal(hud.textContent, 'Back');

  const hMinimal = createHarness({ withDom: false });
  assert.equal(hMinimal.send({ type: 'toast', text: 'Ignored safely' }), true);
}

console.log('content test ok');
