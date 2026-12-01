import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const LOCALES = ['en', 'es', 'ja', 'ko', 'zh_CN', 'zh_TW'];
const localePath = (loc) => new URL(`../_locales/${loc}/messages.json`, import.meta.url);

// 1. Validate all 6 locales parse cleanly and share identical keys + $1/$2 placeholders.
const locales = Object.fromEntries(
  LOCALES.map((loc) => [loc, JSON.parse(readFileSync(localePath(loc), 'utf8'))]),
);

const enKeys = Object.keys(locales.en).sort();
const placeholders = (msg) => [...new Set(msg.match(/\$\d+/g) ?? [])].sort();

for (const loc of LOCALES) {
  const dict = locales[loc];
  assert.deepEqual(
    Object.keys(dict).sort(),
    enKeys,
    `${loc} messages.json keys must match en`,
  );
  for (const key of enKeys) {
    assert.equal(typeof dict[key]?.message, 'string', `${loc}.${key}.message must be a string`);
    assert.ok(dict[key].message.length > 0, `${loc}.${key}.message must be non-empty`);
    assert.deepEqual(
      placeholders(dict[key].message),
      placeholders(locales.en[key].message),
      `${loc}.${key} placeholders must match en`,
    );
  }
}

// Verify new keys exist and footer no longer says changes apply on next Start.
for (const key of ['styleAdaptive', 'stLoadingPct', 'mergeInto']) {
  assert.ok(key in locales.en, `missing ${key} in en`);
}
assert.ok(!/next Start/i.test(locales.en.footer.message), 'en footer should not mention next Start');

// 2. Verify every data-i18n and data-i18n-title attribute in popup.html exists in en locale.
const popupHtml = readFileSync(new URL('../popup.html', import.meta.url), 'utf8');
const i18nAttrs = [...popupHtml.matchAll(/\bdata-i18n(?:-title)?="([^"]+)"/g)].map((m) => m[1]);
assert.ok(i18nAttrs.length > 0, 'popup.html should have data-i18n attributes');
for (const key of i18nAttrs) {
  assert.ok(key in locales.en, `popup.html references unknown i18n key: ${key}`);
}
assert.ok(
  popupHtml.includes('<option value="adaptive" data-i18n="styleAdaptive"></option>'),
  'popup.html should include adaptive skip style option',
);
assert.ok(popupHtml.includes('.voice select'), 'popup.html should style .voice select');

// 3. Execute popup.js in a mocked DOM + chrome harness.
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function makeEl(tag, id = '') {
  const el = {
    tagName: tag.toUpperCase(),
    id,
    children: [],
    dataset: {},
    value: '',
    textContent: '',
    checked: false,
    hidden: false,
    title: '',
    className: '',
    append(...nodes) {
      this.children.push(...nodes);
    },
    replaceChildren(...nodes) {
      this.children = [...nodes];
    },
  };
  return el;
}

function createPopupHarness({
  localInitial = {},
  sessionInitial = {},
  videoTimeImpl = async () => ({ time: 50, videoId: 'vid-1', duration: 300 }),
} = {}) {
  const localStore = { ...localInitial };
  const sessionStore = { ...sessionInitial };
  let localGetCalls = 0;
  let sessionGetCalls = 0;
  const sessionRemoved = [];
  const sessionSets = [];
  const sentMessages = [];
  const changeListeners = [];

  const elements = new Map();
  for (const m of popupHtml.matchAll(/\bid="([^"]+)"/g)) {
    elements.set(m[1], makeEl('div', m[1]));
  }
  elements.get('sec').value = '20';

  const i18nNodes = [...popupHtml.matchAll(/\bdata-i18n="([^"]+)"/g)].map((m) => ({
    dataset: { i18n: m[1] },
    textContent: '',
  }));
  const titleNodes = [...popupHtml.matchAll(/\bdata-i18n-title="([^"]+)"/g)].map((m) => ({
    dataset: { i18nTitle: m[1] },
    title: '',
  }));

  const chrome = {
    i18n: {
      getMessage(key, subs = []) {
        const entry = locales.en[key];
        if (!entry) return '';
        return entry.message.replace(/\$(\d+)/g, (_, idx) => subs[Number(idx) - 1] ?? '');
      },
    },
    tabs: {
      async query() {
        return [{ id: 7 }];
      },
      async sendMessage(_tabId, msg) {
        if (msg?.type === 'time') return videoTimeImpl();
        return null;
      },
    },
    runtime: {
      async sendMessage(msg) {
        sentMessages.push(msg);
      },
    },
    tabCapture: {
      async getMediaStreamId({ targetTabId }) {
        return `stream-${targetTabId}`;
      },
    },
    storage: {
      local: {
        async get(keys) {
          localGetCalls += 1;
          const out = {};
          for (const k of Array.isArray(keys) ? keys : [keys]) {
            if (k in localStore) out[k] = localStore[k];
          }
          return out;
        },
        async set(patch) {
          Object.assign(localStore, patch);
        },
      },
      session: {
        async get(keys) {
          sessionGetCalls += 1;
          const out = {};
          for (const k of Array.isArray(keys) ? keys : [keys]) {
            if (k in sessionStore) out[k] = sessionStore[k];
          }
          return out;
        },
        async set(patch) {
          sessionSets.push(patch);
          Object.assign(sessionStore, patch);
        },
        async remove(key) {
          sessionRemoved.push(key);
          delete sessionStore[key];
        },
      },
      onChanged: {
        addListener(fn) {
          changeListeners.push(fn);
        },
      },
    },
  };

  const document = {
    getElementById: (id) => elements.get(id) ?? null,
    querySelectorAll: (sel) => {
      if (sel === '[data-i18n]') return i18nNodes;
      if (sel === '[data-i18n-title]') return titleNodes;
      return [];
    },
    createElement: (tag) => makeEl(tag),
  };

  const code = readFileSync(new URL('../popup.js', import.meta.url), 'utf8');
  new vm.Script(code, { filename: 'popup.js' }).runInNewContext({
    document,
    chrome,
    Object,
    Math,
    Number,
    String,
    Array,
    Promise,
    Error,
    Infinity,
  });

  const emitChange = (changes, area) => {
    for (const fn of changeListeners) fn(changes, area);
  };

  return {
    elements,
    sentMessages,
    sessionRemoved,
    sessionSets,
    localStore,
    sessionStore,
    emitChange,
    getLocalGetCalls: () => localGetCalls,
    getSessionGetCalls: () => sessionGetCalls,
  };
}

// 3a. Loading percentage status translation, storage cache on session ticks, adaptive jumpRow, and merge UI.
{
  const h = createPopupHarness({
    localInitial: {
      voices: [
        { id: 1, name: 'Alice', seconds: 12, skip: true, clip: 'blob:1' },
        { id: 2, name: null, seconds: 8, skip: false, clip: 'blob:2' },
      ],
      style: 'adaptive',
    },
    sessionInitial: {
      status: 'loading model (42%)…',
      marks: { videoId: 'vid-old', start: 10, end: 25 },
    },
    videoTimeImpl: async () => ({ time: 50, videoId: 'vid-new', duration: 300 }),
  });

  await flush();

  // Stale marks from a different videoId are cleared on startup.
  assert.deepEqual(h.sessionRemoved, ['marks'], 'stale marks from different videoId should be removed on startup');
  assert.equal(h.elements.get('ms').textContent, '–', 'cleared start mark should render as dash');
  assert.equal(h.elements.get('me').textContent, '–', 'cleared end mark should render as dash');

  // Status translation for loading model (42%).
  assert.equal(h.elements.get('status').textContent, 'Loading model (42%)…');
  assert.equal(h.elements.get('statusbox').dataset.state, 'busy');

  // Adaptive skip style shows jumpRow.
  assert.equal(h.elements.get('jumpRow').hidden, false, 'adaptive style should show jumpRow');

  // Startup read storage.local once; subsequent session status updates do NOT trigger extra local.get calls.
  const initialLocalGets = h.getLocalGetCalls();
  assert.equal(initialLocalGets, 1, 'startup should call chrome.storage.local.get once');

  h.emitChange({ status: { newValue: 'listening, score 0.91' } }, 'session');
  h.emitChange({ status: { newValue: 'listening (quiet)' } }, 'session');
  assert.equal(h.getLocalGetCalls(), initialLocalGets, 'session updates must not re-call chrome.storage.local.get');
  assert.equal(h.elements.get('status').textContent, 'Listening (quiet)');
  assert.equal(h.elements.get('statusbox').dataset.state, 'live');

  // Switching style via storage change updates jumpRow and removing style resets to default ('jump').
  h.emitChange({ style: { newValue: 'fast8' } }, 'local');
  assert.equal(h.elements.get('jumpRow').hidden, true, 'fast8 should hide jumpRow');
  h.emitChange({ style: { newValue: undefined } }, 'local');
  assert.equal(h.elements.get('style').value, 'jump', 'undefined newValue should reset to default jump');
  assert.equal(h.elements.get('jumpRow').hidden, false, 'default jump style should show jumpRow');

  // Merge UI: 2 voices -> each voice row has a <select> right before del button.
  const voiceRows = h.elements.get('voices').children;
  assert.equal(voiceRows.length, 2);
  const top0 = voiceRows[0].children[0];
  const mergeSel = top0.children[3];
  assert.equal(mergeSel.tagName, 'SELECT', 'merge select should be inserted before delete button');
  assert.equal(top0.children[4].tagName, 'BUTTON', 'delete button should follow merge select');
  assert.deepEqual(
    mergeSel.children.map((o) => ({ value: o.value, text: o.textContent })),
    [
      { value: '', text: 'Merge into…' },
      { value: '2', text: 'Voice 2' },
    ],
  );

  mergeSel.value = '2';
  mergeSel.onchange();
  assert.deepEqual(
    h.sentMessages.at(-1),
    { to: 'sw', cmd: 'merge', fromId: 1, toId: 2 },
    'selecting merge target should send merge command to sw',
  );
}

// 3b. Single voice omits merge select; mark() & enroll() videoId scoping, fallback number, and duration clamping.
{
  let timeResp = 15;
  const h = createPopupHarness({
    localInitial: {
      voices: [{ id: 1, name: 'Solo', seconds: 10, skip: true, clip: 'blob:1' }],
    },
    videoTimeImpl: async () => timeResp,
  });

  await flush();
  assert.equal(h.elements.get('voices').children[0].children[0].children.length, 4, 'single voice should not render merge select');

  // Fallback plain finite number works for markStart.
  await h.elements.get('markStart').onclick();
  assert.deepEqual(h.sessionStore.marks, { videoId: null, start: 15 });

  // Switch to object response with videoId and short duration; marking end on vid-A sets videoId.
  timeResp = { time: 20, videoId: 'vid-A', duration: 200 };
  await h.elements.get('markEnd').onclick();
  assert.deepEqual(h.sessionStore.marks, { videoId: 'vid-A', start: 15, end: 20 });

  // Marking on a different videoId resets prior mark.
  timeResp = { time: 40, videoId: 'vid-B', duration: 200 };
  await h.elements.get('markStart').onclick();
  assert.deepEqual(h.sessionStore.marks, { videoId: 'vid-B', start: 40 });

  // Enrolling when video switched to vid-C ignores marks from vid-B and clamps to duration.
  timeResp = { time: 190, videoId: 'vid-C', duration: 200 };
  await h.elements.get('enroll').onclick();
  assert.deepEqual(
    h.sentMessages.at(-1),
    { to: 'sw', cmd: 'enroll', tabId: 7, streamId: 'stream-7', range: { start: 190, end: 200 } },
    'enroll should ignore marks from another videoId and clamp end to duration',
  );

  // Enrolling when remaining duration < 3s fails with stRange.
  timeResp = { time: 198, videoId: 'vid-C', duration: 200 };
  await h.elements.get('enroll').onclick();
  assert.equal(h.elements.get('status').textContent, locales.en.stRange.message);
  assert.equal(h.elements.get('statusbox').dataset.state, 'error');

  // Marking when videoTime returns null fails with stNoYT.
  timeResp = null;
  await h.elements.get('markStart').onclick();
  assert.equal(h.elements.get('status').textContent, locales.en.stNoYT.message);
  assert.equal(h.elements.get('statusbox').dataset.state, 'error');
}

// 3c. A live session on another tab is flagged; same tab or idle is not. (Harness active tab id is 7.)
{
  const hint = ` · ${locales.en.otherTab.message}`;
  const h = createPopupHarness({ sessionInitial: { status: 'listening, score 0.91', tabId: 3 } });
  await flush();
  assert.ok(h.elements.get('status').textContent.endsWith(hint), 'live session on another tab shows the hint');
  h.emitChange({ tabId: { newValue: 7 } }, 'session');
  assert.ok(!h.elements.get('status').textContent.endsWith(hint), 'session on this tab shows no hint');
  h.emitChange({ tabId: { newValue: 3 }, status: { newValue: 'stopped' } }, 'session');
  assert.ok(!h.elements.get('status').textContent.endsWith(hint), 'stopped session elsewhere shows no hint');
}

console.log('popup-i18n test ok');
