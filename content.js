// YouTube DOM side. Re-queries <video> each time: YouTube is an SPA.
const video = () => document.querySelector('video.html5-main-video') ?? document.querySelector('video');
const isAd = () => Boolean(document.querySelector('.ad-showing'));
let saved = null; // user's rate/mute before a fast-forward burst
let rec = null; // active marked-range recording
let toastTimer = null;

function videoId() {
  if (typeof location === 'undefined' || !location) return null;
  const href = location.href || '';
  const path = location.pathname || '';
  if (typeof URL === 'function' && href) {
    try {
      const u = new URL(href);
      const v = u.searchParams.get('v');
      if (v) return v;
      const m = u.pathname.match(/\/(?:shorts|live|embed)\/([^/?#]+)/);
      return m ? m[1] : (u.pathname || null);
    } catch {}
  }
  const qm = href.match(/[?&]v=([^&#]+)/);
  if (qm) return decodeURIComponent(qm[1]);
  const pm = path.match(/\/(?:shorts|live|embed)\/([^/?#]+)/);
  return pm ? pm[1] : (path || null);
}

function showToast(text) {
  if (typeof document === 'undefined' || typeof document.getElementById !== 'function' || typeof document.createElement !== 'function') return;
  let el = document.getElementById('hush-skip-hud');
  if (!el) {
    const host = document.querySelector?.('#movie_player, .html5-video-player') ?? document.body;
    if (!host?.appendChild) return;
    el = document.createElement('div');
    el.id = 'hush-skip-hud';
    el.style.cssText = 'position: absolute; top: 14px; right: 14px; z-index: 9999; padding: 5px 10px; border-radius: 999px; background: rgba(20,20,22,.82); color: #fff; font: 600 12px/1.3 system-ui, sans-serif; pointer-events: none; opacity: 1; transition: opacity .2s';
    host.appendChild(el);
  }
  el.textContent = text;
  el.style.opacity = '1';
  if (typeof clearTimeout === 'function' && toastTimer != null) clearTimeout(toastTimer);
  if (typeof setTimeout === 'function') {
    toastTimer = setTimeout(() => { el.style.opacity = '0'; }, 1600);
  }
}

function adaptiveStep(maxJump, streak = 1) {
  const factors = [0.4, 0.7, 1];
  const f = factors[Math.min(Math.max(1, streak) - 1, 2)];
  return Math.min(maxJump, Math.max(3, Math.round(maxJump * f)));
}

function jumpTarget(v, step) {
  if (!Number.isFinite(v.currentTime) || !(step > 0)) return null;
  const end = Number.isFinite(v.duration)
    ? v.duration
    : v.seekable?.length
      ? v.seekable.end(v.seekable.length - 1)
      : NaN;
  if (!Number.isFinite(end)) return null;
  const target = Math.min(v.currentTime + step, end - 1);
  return target > v.currentTime ? target : null;
}

function restore() {
  const v = video();
  if (v && saved) {
    v.playbackRate = saved.rate;
    v.muted = saved.muted;
  }
  saved = null;
}

function endRecording(notify) {
  if (!rec) return;
  const { v, rate, muted, onTime, onPause } = rec;
  rec = null;
  v.removeEventListener('timeupdate', onTime);
  v.removeEventListener('pause', onPause);
  v.pause();
  v.playbackRate = rate;
  v.muted = muted;
  if (notify) chrome.runtime.sendMessage({ to: 'sw', type: 'rangeDone' });
}

// Play the marked range once at 1x, unmuted (a muted element captures silence). Recording starts only
// after the seek lands, and ends at the end mark, or early if the user pauses or the video ends.
function record(v, { start, end }) {
  endRecording(false);
  rec = { v, rate: v.playbackRate, muted: v.muted };
  rec.onTime = () => (isAd() || v.currentTime >= end) && endRecording(true);
  rec.onPause = () => endRecording(true);
  v.pause();
  v.playbackRate = 1;
  v.muted = false;
  v.addEventListener('seeked', () => {
    if (!rec) return;
    v.addEventListener('timeupdate', rec.onTime);
    v.addEventListener('pause', rec.onPause);
    const p = v.play();
    const ok = () => rec && chrome.runtime.sendMessage({ to: 'sw', type: 'rangeStarted' });
    const bad = () => {
      endRecording(false);
      chrome.runtime.sendMessage({ to: 'sw', type: 'stopped', text: 'error: playback blocked' });
    };
    if (p?.then) p.then(ok, bad); else ok();
  }, { once: true });
  v.currentTime = start;
}

chrome.runtime.onMessage.addListener((m, _, reply) => {
  const v = video();
  if (m.type === 'time') {
    if (isAd() || !Number.isFinite(v?.currentTime)) return reply(null);
    return reply({
      time: v.currentTime,
      videoId: videoId(),
      duration: Number.isFinite(v.duration) ? v.duration : null,
    });
  }
  if (m.type === 'toast') {
    showToast(m.text);
    return reply(true);
  }
  if (m.type === 'stop') {
    endRecording(false);
    return restore();
  }
  if (!v) return reply(false);
  if (m.type === 'record') {
    if (isAd() || (Number.isFinite(v.duration) && m.start >= v.duration - 0.5)) return reply(false);
    record(v, m);
    return reply(true);
  }
  if (m.type === 'ff') {
    if (!m.on || isAd()) return restore();
    if (m.style === 'jump' || m.style === 'adaptive') {
      const step = m.style === 'adaptive' ? adaptiveStep(m.jump, m.streak) : m.jump;
      const t = jumpTarget(v, step);
      if (t != null) {
        const delta = Math.round(t - v.currentTime);
        v.currentTime = t;
        showToast(`Hush Skip · +${delta}s`);
      }
      return;
    }
    saved ??= { rate: v.playbackRate, muted: v.muted };
    const rate = m.style === 'fast8' ? 8 : 16;
    v.playbackRate = rate;
    v.muted = true;
    showToast(`Hush Skip · ${rate}×`);
  }
});

// Another video in the same tab: drop burst/recording state; sw.js keeps skipping but cancels an enrollment.
document.addEventListener('yt-navigate-start', () => {
  endRecording(false);
  restore();
  chrome.runtime.sendMessage({ to: 'sw', type: 'videoChanged' });
});
