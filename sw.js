// Relay between popup, offscreen doc (no chrome.storage/tabs there) and content script.
import * as skipper from './skipper.js';

const { tick } = skipper;
const activeTargets = skipper.activeTargets ?? ((vs) => vs.filter((v) => v.skip).flatMap((v) => v.embeddings ?? [v.embedding]));
const mergeVoices = skipper.mergeVoices ?? ((vs) => vs);

const status = (text) => chrome.storage.session.set({ status: text });
const fmt = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;

const sendRuntime = (m) =>
  Promise.resolve()
    .then(() => chrome.runtime.sendMessage(m))
    .catch(() => undefined);

const sendTab = (tabId, m, onErr) =>
  Promise.resolve()
    .then(() => chrome.tabs.sendMessage(tabId, m))
    .catch((e) => (onErr ? onErr(e) : undefined));

function pingOffscreen() {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(v);
    };
    const timer = setTimeout(() => done(null), 25);
    try {
      const ret = chrome.runtime.sendMessage({ to: 'offscreen', cmd: 'ping' }, (res) => {
        void chrome.runtime.lastError;
        done(res);
      });
      if (ret && typeof ret.then === 'function') ret.then(done, () => done(null));
      else if (ret !== undefined) done(ret);
    } catch {
      done(null);
    }
  });
}

async function ensureOffscreen() {
  if (!(await chrome.offscreen.hasDocument())) {
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['USER_MEDIA'],
      justification: 'Analyze tab audio to detect the enrolled speaker',
    });
  }
  for (let i = 0; i < 20; i++) {
    const t0 = Date.now();
    const res = await pingOffscreen();
    if (res?.ok) return;
    const elapsed = Date.now() - t0;
    if (elapsed < 25) await new Promise((r) => setTimeout(r, 25 - elapsed));
  }
}

chrome.runtime.onMessage.addListener((m, sender, reply) => {
  if (m.to !== 'sw') return;
  handle(m, sender).finally(() => reply?.());
  return true; // popup awaits 'stop' before capturing again
});

// Closing the offscreen doc releases the tab capture; a tab can only be captured once at a time.
async function stop(text = 'stopped') {
  const { tabId } = await chrome.storage.session.get('tabId');
  if (tabId) await sendTab(tabId, { type: 'stop' });
  await chrome.offscreen.closeDocument().catch(() => {});
  chrome.action.setBadgeText({ text: '' });
  return status(text);
}

// Only sw.js writes `voices`; edits run one at a time so concurrent ones can't overwrite each other.
let queue = Promise.resolve();
function editVoices(fn) {
  return (queue = queue.then(async () => {
    const s = await chrome.storage.local.get(['voices', 'multi', 'nextId']);
    await chrome.storage.local.set(fn({ voices: [], multi: false, nextId: 1, ...s }));
  }));
}

async function handle(m, sender) {
  switch (m.cmd ?? m.type) {
    case 'enroll':
    case 'start': {
      const { voices = [], threshold = 0.85, style = 'jump', jump = 10 } =
        await chrome.storage.local.get(['voices', 'threshold', 'style', 'jump']);
      const targets = activeTargets(voices);
      if (m.cmd === 'start' && !targets.length) return status('tick a voice to skip first');
      await ensureOffscreen();
      await chrome.storage.session.set({ tabId: m.tabId, mode: m.cmd });
      await sendRuntime({ ...m, to: 'offscreen', targets, threshold, style, jump });
      return chrome.action.setBadgeText({ text: m.cmd === 'start' ? 'ON' : 'REC' });
    }
    case 'stop':
      return stop();
    case 'videoChanged': {
      // Skipping carries on to the next video in the same tab (capture follows the tab);
      // an enrollment's marked range belonged to the old video, so that one is cancelled.
      await chrome.storage.session.remove('marks');
      const { tabId, mode } = await chrome.storage.session.get(['tabId', 'mode']);
      if (sender.tab?.id !== tabId || !(await chrome.offscreen.hasDocument())) return;
      return mode === 'enroll' ? stop('enrollment cancelled: video changed') : status('listening on new video');
    }
    case 'ff':
      return sendTab(m.tabId, m, () => status('reload the YouTube tab (content script missing)'));
    case 'recording':
      sendTab(m.tabId, { type: 'record', ...m.range }, () => stop('reload the YouTube tab, then enroll again'))
        .then((ok) => ok === false && stop('no video on this tab'));
      return status(`recording ${fmt(m.range.start)}–${fmt(m.range.end)}…`);
    case 'rangeStarted':
    case 'rangeDone':
      return sendRuntime({ to: 'offscreen', cmd: m.type === 'rangeStarted' ? 'begin' : 'finish' });
    case 'enrolled': // new voices join the list; the one with the most speech gets ticked
      return editVoices(({ voices, multi, nextId }) => {
        const added = m.voices.map((v, i) => ({
          ...v,
          embedding: v.embedding,
          embeddings: v.embeddings ?? [v.embedding],
          id: nextId + i,
          skip: false,
        }));
        return { voices: tick([...voices, ...added], nextId, true, multi), nextId: nextId + added.length };
      });
    case 'tick':
      return editVoices(({ voices, multi }) => ({ voices: tick(voices, m.id, m.on, multi) }));
    case 'rename':
      return editVoices(({ voices }) => ({ voices: voices.map((v) => (v.id === m.id ? { ...v, name: m.name || undefined } : v)) }));
    case 'delete':
      return editVoices(({ voices }) => ({ voices: voices.filter((v) => v.id !== m.id) }));
    case 'merge':
      return editVoices(({ voices, multi }) => ({ voices: mergeVoices(voices, m.fromId, m.toId, multi) }));
    case 'multi': // turning multi off keeps only the first ticked voice
      return editVoices(({ voices }) => {
        const first = voices.find((v) => v.skip);
        return { multi: m.on, voices: m.on || !first ? voices : tick(voices, first.id, true, false) };
      });
    case 'status':
      return status(m.text);
    case 'stopped':
      return stop(m.text);
  }
}

chrome.storage.onChanged?.addListener(async (changes, area) => {
  if (area !== 'local') return;
  if (!['voices', 'threshold', 'style', 'jump'].some((k) => k in changes)) return;
  const { mode } = await chrome.storage.session.get('mode');
  if (mode !== 'start' || !(await chrome.offscreen.hasDocument())) return;
  const { voices = [], threshold = 0.85, style = 'jump', jump = 10 } =
    await chrome.storage.local.get(['voices', 'threshold', 'style', 'jump']);
  const targets = activeTargets(voices);
  await sendRuntime({ to: 'offscreen', cmd: 'config', targets, threshold, style, jump });
  if (!targets.length) await status('tick a voice to skip first');
});

chrome.commands?.onCommand.addListener(async (cmd) => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return;
  if (cmd === 'mark-start' || cmd === 'mark-end') {
    const key = cmd === 'mark-start' ? 'start' : 'end';
    const resp = await sendTab(tab.id, { type: 'time' });
    let time = null;
    let videoId;
    if (typeof resp === 'number' && Number.isFinite(resp)) {
      time = resp;
    } else if (resp && typeof resp === 'object' && typeof resp.time === 'number' && Number.isFinite(resp.time)) {
      time = resp.time;
      videoId = resp.videoId;
    }
    if (time != null) {
      const { marks = {} } = await chrome.storage.session.get('marks');
      const next = marks.videoId && marks.videoId !== videoId ? {} : { ...marks };
      next[key] = time;
      if (videoId !== undefined) next.videoId = videoId;
      await chrome.storage.session.set({ marks: next });
      await sendTab(tab.id, { type: 'toast', text: `Marked ${key}: ${fmt(time)}` });
    }
  } else if (cmd === 'toggle-skip') {
    if (await chrome.offscreen.hasDocument()) {
      await stop();
      await sendTab(tab.id, { type: 'toast', text: 'Hush Skip: stopped' });
    } else {
      try {
        const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
        await handle({ cmd: 'start', tabId: tab.id, streamId }, {});
        await sendTab(tab.id, { type: 'toast', text: 'Hush Skip: listening' });
      } catch {
        await sendTab(tab.id, { type: 'toast', text: 'Click Hush Skip icon once to start' });
      }
    }
  }
});
