import assert from 'node:assert/strict';

const runtimeListeners = [];
const storageListeners = [];
const commandListeners = [];

let localStore = {};
let sessionStore = {};
let hasDoc = false;
let badgeText = '';
let localStorageDelayMs = 0;

let sentRuntime = [];
let sentTabs = [];
let createDocCalls = [];
let closeDocCalls = 0;
let pingAttempts = 0;
let pingFailCount = 0;
let useCallbackPing = false;
let tabTimeResponse = 0;
let streamIdBehavior = () => Promise.resolve('stream-cmd');

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

globalThis.chrome = {
  runtime: {
    lastError: null,
    getURL: (p) => `chrome-extension://test/${p}`,
    onMessage: {
      addListener(fn) {
        runtimeListeners.push(fn);
      },
    },
    sendMessage(msg, cb) {
      sentRuntime.push(msg);
      if (msg?.to === 'offscreen' && msg?.cmd === 'ping') {
        pingAttempts++;
        const shouldFail = pingAttempts <= pingFailCount;
        if (useCallbackPing) {
          if (shouldFail) return undefined; // test undefined return fallback before retry succeeds
          setTimeout(() => cb?.({ ok: true }), 1);
          return undefined;
        }
        if (shouldFail) return Promise.resolve(null);
        // Route ping through offscreen.js's registered listener to test real handler too
        let reply;
        for (const fn of runtimeListeners) {
          fn(msg, {}, (res) => { reply = res; });
        }
        return Promise.resolve(reply);
      }
      if (cb) {
        cb(undefined);
        return undefined;
      }
      return Promise.resolve(undefined);
    },
  },
  offscreen: {
    hasDocument: async () => hasDoc,
    createDocument: async (opts) => {
      createDocCalls.push(opts);
      hasDoc = true;
    },
    closeDocument: async () => {
      closeDocCalls++;
      hasDoc = false;
    },
  },
  storage: {
    local: {
      async get(keys) {
        if (localStorageDelayMs) await sleep(localStorageDelayMs);
        const list = Array.isArray(keys) ? keys : [keys];
        const out = {};
        for (const k of list) if (k in localStore) out[k] = clone(localStore[k]);
        return out;
      },
      async set(obj) {
        if (localStorageDelayMs) await sleep(localStorageDelayMs);
        for (const [k, v] of Object.entries(obj)) {
          if (v === undefined) delete localStore[k];
          else localStore[k] = clone(v);
        }
      },
    },
    session: {
      async get(keys) {
        const list = Array.isArray(keys) ? keys : [keys];
        const out = {};
        for (const k of list) if (k in sessionStore) out[k] = clone(sessionStore[k]);
        return out;
      },
      async set(obj) {
        for (const [k, v] of Object.entries(obj)) sessionStore[k] = clone(v);
      },
      async remove(keys) {
        for (const k of Array.isArray(keys) ? keys : [keys]) delete sessionStore[k];
      },
    },
    onChanged: {
      addListener(fn) {
        storageListeners.push(fn);
      },
    },
  },
  tabs: {
    async query() {
      return [{ id: 7, url: 'https://www.youtube.com/watch?v=abc' }];
    },
    async sendMessage(tabId, msg) {
      sentTabs.push({ tabId, msg });
      if (msg?.type === 'time') return tabTimeResponse;
      return true;
    },
  },
  action: {
    setBadgeText({ text }) {
      badgeText = text;
    },
  },
  tabCapture: {
    getMediaStreamId: (opts) => streamIdBehavior(opts),
  },
  commands: {
    onCommand: {
      addListener(fn) {
        commandListeners.push(fn);
      },
    },
  },
};

await import('../sw.js');
const { wavDataUrl } = await import('../offscreen.js');

async function dispatchToSw(msg, sender = {}) {
  for (const fn of runtimeListeners) {
    let waited;
    const p = new Promise((resolve) => {
      const ret = fn(msg, sender, resolve);
      if (ret !== true) resolve();
    });
    waited = p;
    await waited;
  }
}

// 1. ensureOffscreen ping handshake retry before dispatching start/enroll
localStore = { voices: [{ id: 1, skip: true, embedding: [1, 0], embeddings: [[1, 0]] }] };
sessionStore = {};
hasDoc = false;
sentRuntime = [];
createDocCalls = [];
pingAttempts = 0;
pingFailCount = 3;
useCallbackPing = false;

await dispatchToSw({ to: 'sw', cmd: 'start', tabId: 7, streamId: 'stream-1' });
assert.equal(createDocCalls.length, 1);
assert.equal(createDocCalls[0].url, 'offscreen.html');
assert.equal(pingAttempts, 4, 'ensureOffscreen retries ping until { ok: true }');
const startIdx = sentRuntime.findIndex((m) => m.to === 'offscreen' && m.cmd === 'start');
const lastPingIdx = sentRuntime.map((m) => m.cmd).lastIndexOf('ping');
assert.ok(startIdx > lastPingIdx && lastPingIdx >= 3, 'start is dispatched only after ping succeeds');
assert.equal(sentRuntime[startIdx].streamId, 'stream-1');
assert.equal(badgeText, 'ON');

// Also verify callback/undefined ping handling for enroll
hasDoc = true;
sentRuntime = [];
pingAttempts = 0;
pingFailCount = 1;
useCallbackPing = true;
await dispatchToSw({ to: 'sw', cmd: 'enroll', tabId: 7, streamId: 'stream-2', range: { start: 1, end: 5 } });
assert.equal(pingAttempts, 2, 'handles undefined ping return and callback response');
assert.equal(badgeText, 'REC');
useCallbackPing = false;

// 2. editVoices serialized concurrency queue (enrolled, tick, rename, delete, merge, multi)
localStore = { voices: [], multi: false, nextId: 1 };
localStorageDelayMs = 5;
await Promise.all([
  dispatchToSw({
    to: 'sw',
    type: 'enrolled',
    voices: [
      { embedding: [1, 0], seconds: 4, clip: 'data:a' },
      { embedding: [0, 1], seconds: 2, clip: 'data:b' },
    ],
  }),
  dispatchToSw({ to: 'sw', cmd: 'multi', on: true }),
  dispatchToSw({ to: 'sw', cmd: 'tick', id: 2, on: true }),
  dispatchToSw({ to: 'sw', cmd: 'rename', id: 1, name: 'Host' }),
]);
localStorageDelayMs = 0;

assert.equal(localStore.voices.length, 2, 'serialized queue preserves all concurrent voice updates');
assert.equal(localStore.nextId, 3);
assert.equal(localStore.multi, true);
assert.equal(localStore.voices[0].name, 'Host');
assert.equal(localStore.voices[0].skip, true);
assert.deepEqual(localStore.voices[0].embeddings, [[1, 0]]);
assert.equal(localStore.voices[1].skip, true);
assert.deepEqual(localStore.voices[1].embeddings, [[0, 1]]);

await dispatchToSw({ to: 'sw', cmd: 'multi', on: false });
assert.deepEqual(localStore.voices.map((v) => v.skip), [true, false], 'disabling multi keeps first ticked voice');

await dispatchToSw({ to: 'sw', cmd: 'merge', fromId: 2, toId: 1 });
assert.deepEqual(localStore.voices.map((v) => v.id), [1], 'merge combines voice 2 into voice 1');
assert.deepEqual(localStore.voices[0].embeddings, [[1, 0], [0, 1]]);
assert.equal(localStore.voices[0].seconds, 6);

await dispatchToSw({ to: 'sw', type: 'enrolled', voices: [{ embedding: [0, 1], seconds: 3, clip: 'data:c' }] });
await dispatchToSw({ to: 'sw', cmd: 'delete', id: 3 });
assert.deepEqual(localStore.voices.map((v) => v.id), [1], 'delete removes target voice');

// 3. videoChanged clears marks in chrome.storage.session
sessionStore = { marks: { start: 10, end: 20, videoId: 'old' }, tabId: 7, mode: 'enroll' };
hasDoc = true;
closeDocCalls = 0;
await dispatchToSw({ to: 'sw', type: 'videoChanged' }, { tab: { id: 7 } });
assert.equal('marks' in sessionStore, false, 'videoChanged removes stale marks');
assert.equal(closeDocCalls, 1, 'enrollment cancels on videoChanged');
assert.equal(sessionStore.status, 'enrollment cancelled: video changed');

sessionStore = { marks: { start: 30, videoId: 'v2' }, tabId: 7, mode: 'start' };
hasDoc = false;
await dispatchToSw({ to: 'sw', type: 'videoChanged' }, { tab: { id: 99 } });
assert.equal('marks' in sessionStore, false, 'videoChanged removes marks even from inactive tab');

// 4. Live chrome.storage.onChanged pushing cmd: 'config' to offscreen
localStore = {
  voices: [{ id: 1, skip: true, embedding: [1, 0], embeddings: [[1, 0], [0.9, 0.1]] }],
  threshold: 0.9,
  style: 'fast8',
  jump: 15,
};
sessionStore = { tabId: 7, mode: 'start' };
hasDoc = true;
sentRuntime = [];
for (const fn of storageListeners) await fn({ threshold: { oldValue: 0.85, newValue: 0.9 } }, 'local');
assert.deepEqual(sentRuntime, [{
  to: 'offscreen',
  cmd: 'config',
  targets: [[1, 0], [0.9, 0.1]],
  threshold: 0.9,
  style: 'fast8',
  jump: 15,
}]);

localStore.voices[0].skip = false;
sentRuntime = [];
for (const fn of storageListeners) await fn({ voices: { newValue: localStore.voices } }, 'local');
assert.equal(sentRuntime[0].cmd, 'config');
assert.deepEqual(sentRuntime[0].targets, []);
assert.equal(sessionStore.status, 'tick a voice to skip first');

// 5. Keyboard commands (mark-start, mark-end, toggle-skip)
sessionStore = {};
sentTabs = [];
tabTimeResponse = { time: 65, videoId: 'vidA' };
for (const fn of commandListeners) await fn('mark-start');
assert.deepEqual(sessionStore.marks, { start: 65, videoId: 'vidA' });
assert.deepEqual(sentTabs.at(-1), { tabId: 7, msg: { type: 'toast', text: 'Marked start: 1:05' } });

tabTimeResponse = { time: 125, videoId: 'vidA' };
for (const fn of commandListeners) await fn('mark-end');
assert.deepEqual(sessionStore.marks, { start: 65, end: 125, videoId: 'vidA' });
assert.deepEqual(sentTabs.at(-1), { tabId: 7, msg: { type: 'toast', text: 'Marked end: 2:05' } });

tabTimeResponse = { time: 10, videoId: 'vidB' };
for (const fn of commandListeners) await fn('mark-start');
assert.deepEqual(sessionStore.marks, { start: 10, videoId: 'vidB' }, 'changing videoId resets prior marks');

sessionStore = {};
tabTimeResponse = 42;
for (const fn of commandListeners) await fn('mark-start');
assert.deepEqual(sessionStore.marks, { start: 42 }, 'accepts plain finite number');
assert.deepEqual(sentTabs.at(-1), { tabId: 7, msg: { type: 'toast', text: 'Marked start: 0:42' } });

hasDoc = true;
for (const fn of commandListeners) await fn('toggle-skip');
assert.equal(hasDoc, false);
assert.deepEqual(sentTabs.at(-1), { tabId: 7, msg: { type: 'toast', text: 'Hush Skip: stopped' } });

localStore.voices = [{ id: 1, skip: true, embedding: [1, 0], embeddings: [[1, 0]] }];
pingFailCount = 0;
pingAttempts = 0;
streamIdBehavior = () => Promise.resolve('stream-toggle');
for (const fn of commandListeners) await fn('toggle-skip');
assert.equal(hasDoc, true);
assert.deepEqual(sentTabs.at(-1), { tabId: 7, msg: { type: 'toast', text: 'Hush Skip: listening' } });

hasDoc = false;
streamIdBehavior = () => Promise.reject(new Error('activeTab required'));
for (const fn of commandListeners) await fn('toggle-skip');
assert.deepEqual(sentTabs.at(-1), { tabId: 7, msg: { type: 'toast', text: 'Click Hush Skip icon once to start' } });

// 6. wavDataUrl produces a valid 44-byte RIFF/WAVE header + PCM payload
const samples = new Float32Array([0, 1, -1, 0.5]);
const url = wavDataUrl(samples);
assert.ok(url.startsWith('data:audio/wav;base64,'));
const buf = Buffer.from(url.slice('data:audio/wav;base64,'.length), 'base64');
assert.equal(buf.length, 44 + samples.length * 2);
assert.equal(buf.toString('ascii', 0, 4), 'RIFF');
assert.equal(buf.readUInt32LE(4), 36 + samples.length * 2);
assert.equal(buf.toString('ascii', 8, 16), 'WAVEfmt ');
assert.equal(buf.readUInt32LE(16), 16);
assert.equal(buf.readUInt16LE(20), 1);
assert.equal(buf.readUInt16LE(22), 1);
assert.equal(buf.readUInt32LE(24), 16000);
assert.equal(buf.readUInt32LE(28), 32000);
assert.equal(buf.readUInt16LE(32), 2);
assert.equal(buf.readUInt16LE(34), 16);
assert.equal(buf.toString('ascii', 36, 40), 'data');
assert.equal(buf.readUInt32LE(40), samples.length * 2);
assert.equal(buf.readInt16LE(44), 0);
assert.equal(buf.readInt16LE(46), 32767);
assert.equal(buf.readInt16LE(48), -32767);
assert.equal(buf.readInt16LE(50), Math.trunc(0.5 * 32767));

console.log('runtime test ok');
