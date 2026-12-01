const $ = (id) => document.getElementById(id);
const t = (key, subs) => chrome.i18n.getMessage(key, subs?.map(String));
for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
for (const el of document.querySelectorAll('[data-i18n-title]')) el.title = t(el.dataset.i18nTitle);

const fmt = (s) => (s == null ? '–' : `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`);
const activeTab = async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
const videoTime = async (tab) => {
  if (!tab) return null;
  const res = await chrome.tabs.sendMessage(tab.id, { type: 'time' });
  if (typeof res === 'number') {
    return Number.isFinite(res) ? { time: res, videoId: null, duration: null } : null;
  }
  if (res && typeof res === 'object') {
    const time = typeof res.time === 'number' && Number.isFinite(res.time) ? res.time : null;
    const duration = typeof res.duration === 'number' && Number.isFinite(res.duration) ? res.duration : null;
    return { time, videoId: res.videoId ?? null, duration };
  }
  return null;
};
const toSw = (m) => chrome.runtime.sendMessage({ to: 'sw', ...m }); // sw.js is the only writer of voices
const voiceName = (v) => v.name ?? t('voiceN', [v.id]);

// sw.js/offscreen.js emit English status text (offscreen docs have no chrome.i18n); translate known patterns here.
const STATUS = [
  [/^idle$/, 'stIdle'], [/^stopped$/, 'stStopped'], [/^tick a voice to skip first$/, 'stTickFirst'], [/^reload the YouTube tab/, 'stReload'],
  [/^loading model \((\d+)%\)/, 'stLoadingPct'], [/^loading model/, 'stLoading'], [/^recording ([\d:]+)–([\d:]+)/, 'stRecording'], [/^listening \(quiet\)$/, 'stQuiet'],
  [/^listening, score (\S+)$/, 'stScore'], [/^listening on new video$/, 'stNewVideo'], [/^found (\d+) voice/, 'stFound'],
  [/^enrollment cancelled/, 'stCancelled'], [/^no video on this tab$/, 'stNoVideo'], [/^(?:model )?error: (.*)$/s, 'stError'],
];
const translate = (s) => {
  for (const [re, key] of STATUS) {
    const m = s.match(re);
    if (m) return t(key, m.slice(1)) || s;
  }
  return s; // e.g. raw Chrome errors from tabCapture
};

// Status is free text from sw.js/offscreen.js; map it to a dot color.
const stateOf = (s) =>
  /^listening/.test(s) ? 'live' : /^(recording|loading)/.test(s) ? 'busy' : /error|reload|first|captur|cancel|no video/i.test(s) ? 'error' : 'idle';
const fail = (msg) => {
  $('status').textContent = msg;
  $('statusbox').dataset.state = 'error';
};

const LOCAL_DEFAULTS = { voices: [], threshold: 0.85, multi: false, style: 'jump', jump: 10 };
const SESSION_DEFAULTS = { status: 'idle', marks: {}, tabId: null };
const localDefault = (k) => (k === 'voices' ? [] : LOCAL_DEFAULTS[k]);
const sessionDefault = (k) => (k === 'marks' ? {} : SESSION_DEFAULTS[k]);
const localState = { ...LOCAL_DEFAULTS, voices: [] };
const sessionState = { ...SESSION_DEFAULTS, marks: {} };
let hereTabId = null; // the tab this popup was opened on

function show() {
  const { voices, threshold, multi, style, jump } = localState;
  const { status, marks, tabId } = sessionState;
  const ticked = voices.filter((v) => v.skip).map(voiceName);
  $('voice').textContent = ticked.length ? ticked.join(', ') : t('none');
  // One session at a time: Start/Enroll here would stop the one running in the other tab.
  const elsewhere = hereTabId != null && tabId != null && tabId !== hereTabId && /live|busy/.test(stateOf(status));
  $('status').textContent = translate(status) + (elsewhere ? ` · ${t('otherTab')}` : '');
  $('statusbox').dataset.state = stateOf(status);
  $('thr').value = threshold;
  $('thrv').textContent = (+threshold).toFixed(2);
  $('multi').checked = multi;
  $('style').value = style;
  $('jump').value = jump;
  $('jumpRow').hidden = style !== 'jump' && style !== 'adaptive';
  $('ms').textContent = fmt(marks.start);
  $('me').textContent = fmt(marks.end);
}
function showVoices() {
  const { voices } = localState;
  $('voices').replaceChildren(...voices.map((v) => {
    const skip = Object.assign(document.createElement('input'), { type: 'checkbox', checked: v.skip, title: t('skipThis') });
    skip.onchange = () => toSw({ cmd: 'tick', id: v.id, on: skip.checked });
    const name = Object.assign(document.createElement('input'), { type: 'text', value: voiceName(v), placeholder: t('namePh') });
    name.onchange = () => toSw({ cmd: 'rename', id: v.id, name: name.value.trim() });
    const meta = Object.assign(document.createElement('span'), { className: 'muted', textContent: t('speechSeconds', [v.seconds]) });
    const del = Object.assign(document.createElement('button'), { textContent: '✕', title: t('deleteVoice') });
    del.onclick = () => toSw({ cmd: 'delete', id: v.id });
    const top = Object.assign(document.createElement('div'), { className: 'top' });
    if (voices.length > 1) {
      const merge = document.createElement('select');
      merge.append(Object.assign(document.createElement('option'), { value: '', textContent: t('mergeInto') }));
      for (const other of voices) {
        if (other.id === v.id) continue;
        merge.append(Object.assign(document.createElement('option'), { value: String(other.id), textContent: voiceName(other) }));
      }
      merge.onchange = () => {
        if (merge.value) toSw({ cmd: 'merge', fromId: v.id, toId: +merge.value });
      };
      top.append(skip, name, meta, merge, del);
    } else {
      top.append(skip, name, meta, del);
    }
    const row = Object.assign(document.createElement('div'), { className: v.skip ? 'voice picked' : 'voice' });
    row.append(top, Object.assign(document.createElement('audio'), { controls: true, src: v.clip }));
    return row;
  }));
}
async function init() {
  const [localData, sessionData] = await Promise.all([
    chrome.storage.local.get(['voices', 'threshold', 'multi', 'style', 'jump']),
    chrome.storage.session.get(['status', 'marks', 'tabId']),
  ]);
  for (const k of Object.keys(LOCAL_DEFAULTS)) {
    localState[k] = localData?.[k] ?? localDefault(k);
  }
  for (const k of Object.keys(SESSION_DEFAULTS)) {
    sessionState[k] = sessionData?.[k] ?? sessionDefault(k);
  }
  show();
  showVoices();
  const tab = await activeTab().catch(() => null);
  hereTabId = tab?.id ?? null;
  show();
  const info = await videoTime(tab).catch(() => null);
  if (info?.videoId && sessionState.marks?.videoId && sessionState.marks.videoId !== info.videoId) {
    sessionState.marks = {};
    show();
    await chrome.storage.session.remove('marks');
  }
}
init();
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local') {
    for (const [k, { newValue }] of Object.entries(changes)) {
      if (k in LOCAL_DEFAULTS) localState[k] = newValue ?? localDefault(k);
    }
  } else if (area === 'session') {
    for (const [k, { newValue }] of Object.entries(changes)) {
      if (k in SESSION_DEFAULTS) sessionState[k] = newValue ?? sessionDefault(k);
    }
  }
  show();
  if (area === 'local' && 'voices' in changes) showVoices(); // not on status ticks: re-rendering would stop sample playback
});

$('thr').oninput = () => {
  localState.threshold = +$('thr').value;
  $('thrv').textContent = localState.threshold.toFixed(2);
  chrome.storage.local.set({ threshold: localState.threshold });
};
$('style').onchange = () => {
  localState.style = $('style').value;
  show();
  chrome.storage.local.set({ style: localState.style });
};
$('jump').onchange = () => {
  localState.jump = Math.min(60, Math.max(3, +$('jump').value || 10));
  chrome.storage.local.set({ jump: localState.jump });
};
$('multi').onchange = () => toSw({ cmd: 'multi', on: $('multi').checked });

// The popup closes when the user clicks the page; marks live in session storage so they survive that.
async function mark(key) {
  try {
    const info = await videoTime(await activeTab());
    if (!info || info.time == null) {
      fail(t('stNoYT'));
      return;
    }
    const marks = sessionState.marks || {};
    const next = marks.videoId && marks.videoId !== info.videoId
      ? { videoId: info.videoId, [key]: info.time }
      : { ...marks, videoId: info.videoId, [key]: info.time };
    sessionState.marks = next;
    await chrome.storage.session.set({ marks: next });
  } catch {
    fail(t('stNoYT'));
  }
}
$('markStart').onclick = () => mark('start');
$('markEnd').onclick = () => mark('end');
$('clearMarks').onclick = () => {
  sessionState.marks = {};
  show();
  return chrome.storage.session.remove('marks');
};

// Opening the popup grants activeTab, which tabCapture needs; there is no auto-start on page load.
async function run(cmd) {
  try {
    const tab = await activeTab();
    if (!tab) throw new Error(t('stNoYT'));
    let range;
    if (cmd === 'enroll') {
      const info = await videoTime(tab).catch(() => null);
      if (!info || info.time == null) throw new Error(t('stNoYT'));
      const marks = sessionState.marks || {};
      const validMarks = marks.videoId && marks.videoId !== info.videoId ? {} : marks;
      const start = validMarks.start ?? info.time;
      const rawEnd = validMarks.end ?? start + +$('sec').value;
      const end = Math.min(rawEnd, start + 120, info.duration ?? Infinity);
      if (!(end - start >= 3)) throw new Error(t('stRange'));
      range = { start, end };
    }
    await toSw({ cmd: 'stop' }); // free any previous capture first
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
    toSw({ cmd, tabId: tab.id, streamId, range });
  } catch (e) {
    fail(e.message); // e.g. tab already captured: press Stop first
  }
}
$('enroll').onclick = () => run('enroll');
$('start').onclick = () => run('start');
$('stop').onclick = () => toSw({ cmd: 'stop' });
