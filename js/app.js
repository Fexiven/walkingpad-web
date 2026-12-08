import { hex, clamp, round1 } from './util.js';
import { bluetoothAvailable, requestDevice, openPad } from './connection.js';
import { createWilinkSim, createFtmsSim } from './sim.js';

const $ = (id) => document.getElementById(id);
const KM_PER_MI = 1.609344;

// ---------- settings (per-browser convenience only) ----------

const DEFAULTS = { units: 'kmh', step: 0.5, maxSpeed: 6, presets: [2.0, 3.5, 4.5, 6.0], wakeLock: true };

function loadSettings() {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem('walkingpad-web:settings') || '{}') };
  } catch {
    return { ...DEFAULTS };
  }
}

function saveSettings() {
  try {
    localStorage.setItem('walkingpad-web:settings', JSON.stringify(settings));
  } catch {
    /* private mode etc. */
  }
}

const settings = loadSettings();

// ---------- state ----------

let pad = null;
let lastDevice = null;
let target = 2.0;
let speedTimer = null;
let wakeLock = null;
const logLines = [];

/** Session totals that survive pauses and the pad resetting its counters. */
const session = {
  keys: ['timeS', 'distanceKm', 'steps', 'kcal'],
  offset: {},
  last: {},
  reset() {
    for (const k of this.keys) {
      this.offset[k] = -(this.last[k] ?? 0);
    }
  },
  update(st) {
    const out = {};
    for (const k of this.keys) {
      const v = st[k];
      if (v == null) {
        out[k] = null;
        continue;
      }
      if (this.offset[k] == null) this.offset[k] = 0;
      if (this.last[k] != null && v < this.last[k]) this.offset[k] += this.last[k]; // counter reset on the pad
      this.last[k] = v;
      out[k] = Math.max(0, this.offset[k] + v);
    }
    return out;
  },
  clear() {
    this.offset = {};
    this.last = {};
  },
};

// ---------- formatting ----------

const mph = () => settings.units === 'mph';
const speedUnit = () => (mph() ? 'mph' : 'km/h');
const fmtSpeed = (kmh) => (mph() ? kmh / KM_PER_MI : kmh).toFixed(1);
const fmtDist = (km) => (mph() ? km / KM_PER_MI : km).toFixed(2);

function fmtTime(s) {
  s = Math.floor(s || 0);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

const STATE_TEXT = { running: 'Walking', starting: 'Starting…', stopping: 'Slowing down…', paused: 'Paused', stopped: 'Stopped', standby: 'Standby' };

// ---------- UI helpers ----------

let toastTimer;
function toast(msg, ms = 4000) {
  const el = $('toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), ms);
}

function setConn(state, text) {
  $('conn').dataset.state = state;
  $('conn-text').textContent = text;
}

function showView(view) {
  $('connect-card').hidden = view !== 'connect';
  $('control').hidden = view !== 'control';
  $('reconnect-card').hidden = view !== 'reconnect';
}

function caps() {
  const c = pad?.capabilities ?? { minSpeed: 0.5, maxSpeed: 6, step: 0.1 };
  return { min: c.minSpeed, max: Math.max(c.minSpeed, Math.min(c.maxSpeed, settings.maxSpeed)) };
}

function renderTarget() {
  const { min, max } = caps();
  target = round1(clamp(target, min, max));
  const slider = $('slider');
  slider.min = min;
  slider.max = max;
  slider.value = target;
  $('target').textContent = fmtSpeed(target);
  $('target-unit').textContent = speedUnit();
  for (const b of $('presets').children) b.setAttribute('aria-pressed', String(Math.abs(Number(b.dataset.kmh) - target) < 0.05));
}

function renderPresets() {
  const box = $('presets');
  box.replaceChildren();
  const { min, max } = caps();
  for (const kmh of settings.presets.filter((v) => v >= min && v <= max)) {
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.kmh = kmh;
    b.textContent = `${fmtSpeed(kmh)} ${speedUnit()}`;
    b.addEventListener('click', () => changeTarget(kmh, true));
    box.append(b);
  }
  renderTarget();
}

function renderUnits() {
  $('speed-unit').textContent = speedUnit();
  $('st-dist-unit').textContent = mph() ? 'mi' : 'km';
  $('st-avg-unit').textContent = speedUnit();
  renderPresets();
  if (pad?.status) renderStatus(pad.status);
}

function renderStatus(st) {
  $('speed').textContent = fmtSpeed(st.speed);
  const stateEl = $('state');
  stateEl.dataset.state = st.state;
  stateEl.textContent = STATE_TEXT[st.state] ?? st.state;

  const running = st.state === 'running' || st.state === 'starting';
  const startBtn = $('btn-start');
  startBtn.textContent = running ? 'Pause' : st.state === 'paused' || st.state === 'stopping' ? 'Resume' : 'Start';
  startBtn.disabled = st.state === 'standby' && !pad?.capabilities.modes;

  const tot = session.update(st);
  $('st-time').textContent = fmtTime(tot.timeS);
  $('st-dist').textContent = fmtDist(tot.distanceKm ?? 0);
  $('st-steps').textContent = tot.steps == null ? '—' : tot.steps.toLocaleString();
  const avg = tot.timeS > 0 && tot.distanceKm != null ? tot.distanceKm / (tot.timeS / 3600) : 0;
  $('st-avg').textContent = fmtSpeed(avg);
  $('tile-kcal').hidden = tot.kcal == null;
  if (tot.kcal != null) $('st-kcal').textContent = Math.round(tot.kcal);

  for (const b of $('modes').children) b.setAttribute('aria-pressed', String(b.dataset.mode === st.mode));
  updateWakeLock(running || st.state === 'stopping');
}

function addLog({ dir, bytes, note, quiet, t }) {
  const time = new Date(t).toLocaleTimeString([], { hour12: false });
  logLines.push({ quiet, text: `${time} ${dir.padEnd(4)} ${hex(bytes)}${note ? `  ${note}` : ''}` });
  if (logLines.length > 400) logLines.shift();
  if ($('log-card').open) renderLog();
}

function renderLog() {
  const verbose = $('log-verbose').checked;
  const el = $('log');
  const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
  el.textContent = logLines.filter((l) => verbose || !l.quiet).map((l) => l.text).join('\n');
  if (nearBottom) el.scrollTop = el.scrollHeight;
}

// ---------- wake lock ----------

async function updateWakeLock(active) {
  if (!('wakeLock' in navigator)) return;
  try {
    if (active && settings.wakeLock && !wakeLock && document.visibilityState === 'visible') {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => (wakeLock = null));
    } else if ((!active || !settings.wakeLock) && wakeLock) {
      await wakeLock.release();
      wakeLock = null;
    }
  } catch {
    /* not allowed right now */
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && pad?.status) updateWakeLock(pad.status.state === 'running');
});

// ---------- actions ----------

const fail = (e) => {
  console.error(e);
  toast(e?.message || String(e));
};

function changeTarget(kmh, immediate = false) {
  target = kmh;
  renderTarget();
  if (!pad?.running) return;
  clearTimeout(speedTimer);
  speedTimer = setTimeout(() => pad?.setSpeed(target).catch(fail), immediate ? 0 : 400);
}

async function attach(device) {
  lastDevice = device;
  setConn('busy', `Connecting to ${device.name || 'device'}…`);
  let p;
  try {
    p = await openPad(device);
  } catch (e) {
    setConn('off', 'Not connected');
    throw e;
  }
  pad = p;
  p.addEventListener('status', (e) => p === pad && renderStatus(e.detail));
  p.addEventListener('log', (e) => addLog(e.detail));
  p.addEventListener('error', (e) => fail(e.detail));
  p.addEventListener('disconnected', () => {
    if (p !== pad) return;
    pad = null;
    updateWakeLock(false);
    setConn('off', 'Disconnected');
    showView(lastDevice ? 'reconnect' : 'connect');
  });
  try {
    await p.init();
  } catch (e) {
    p.disconnect();
    throw e;
  }
  setConn('on', `${p.name} · ${p.protocol}`);
  $('device-name').textContent = p.name;
  $('modes').hidden = !p.capabilities.modes;
  renderPresets();
  showView('control');
}

async function connectReal() {
  try {
    const device = await requestDevice({ showAll: $('opt-showall').checked });
    session.clear();
    await attach(device);
  } catch (e) {
    if (e?.name === 'NotFoundError' && /cancel/i.test(e.message)) return; // chooser closed
    fail(e);
  }
}

async function connectDemo(kind = 'wilink') {
  const device = kind === 'ftms' ? createFtmsSim() : createWilinkSim();
  session.clear();
  await attach(device).catch(fail);
  toast('Demo mode: a simulated pad, no Bluetooth involved.');
}

async function toggleStart() {
  if (!pad) return;
  const st = pad.status?.state;
  try {
    if (st === 'running' || st === 'starting') await pad.pause();
    else await pad.start(target);
  } catch (e) {
    fail(e);
  }
}

// ---------- wiring ----------

function initSettingsForm() {
  const f = $('settings-form');
  f.units.value = settings.units;
  f.step.value = String(settings.step);
  f.maxSpeed.value = settings.maxSpeed;
  f.presets.value = settings.presets.join(', ');
  f.wakeLock.checked = settings.wakeLock;
  f.addEventListener('change', () => {
    settings.units = f.units.value;
    settings.step = Number(f.step.value) || 0.5;
    settings.maxSpeed = clamp(Number(f.maxSpeed.value) || DEFAULTS.maxSpeed, 1, 20);
    const presets = f.presets.value
      .split(/[,;\s]+/)
      .map(Number)
      .filter((v) => v > 0);
    settings.presets = presets.length ? presets : DEFAULTS.presets;
    settings.wakeLock = f.wakeLock.checked;
    saveSettings();
    renderUnits();
    if (pad?.status) updateWakeLock(pad.status.state === 'running');
  });
}

function showNotice(html) {
  const n = $('notice');
  n.innerHTML = html;
  n.hidden = false;
}

function checkSupport() {
  if (!window.isSecureContext) {
    showNotice('<p><strong>This page needs HTTPS.</strong> Bluetooth only works on https:// pages or on localhost.</p>');
    $('btn-connect').disabled = true;
    return;
  }
  if (!bluetoothAvailable()) {
    const linux = /Linux/.test(navigator.userAgent) && !/Android/.test(navigator.userAgent);
    showNotice(
      linux
        ? '<p><strong>Web Bluetooth is turned off in this browser.</strong> On Linux, Chrome and Chromium ship with it disabled.</p>' +
            '<p>Open <code>chrome://flags/#enable-web-bluetooth</code>, enable it and restart the browser. If the pad still doesn\'t show up, also enable <code>chrome://flags/#enable-experimental-web-platform-features</code>.</p>'
        : '<p><strong>This browser doesn\'t support Web Bluetooth.</strong> Use Chrome, Edge or Opera on desktop or Android. On iPhone and iPad, use the Bluefy browser. Firefox and Safari don\'t support it.</p>',
    );
    $('btn-connect').disabled = true;
    return;
  }
  navigator.bluetooth.getAvailability?.().then((ok) => {
    if (!ok) showNotice('<p><strong>No Bluetooth adapter available.</strong> Check that Bluetooth is switched on.</p>');
  });
}

function init() {
  checkSupport();
  initSettingsForm();
  renderUnits();

  $('btn-connect').addEventListener('click', connectReal);
  $('btn-demo').addEventListener('click', () => connectDemo('wilink'));
  $('btn-start').addEventListener('click', toggleStart);
  $('btn-stop').addEventListener('click', () => pad?.stop().catch(fail));
  $('btn-up').addEventListener('click', () => changeTarget(target + settings.step));
  $('btn-down').addEventListener('click', () => changeTarget(target - settings.step));
  $('slider').addEventListener('input', (e) => {
    target = Number(e.target.value);
    renderTarget();
  });
  $('slider').addEventListener('change', (e) => changeTarget(Number(e.target.value), true));
  $('btn-reset').addEventListener('click', () => {
    session.reset();
    if (pad?.status) renderStatus(pad.status);
  });
  $('btn-disconnect').addEventListener('click', () => {
    lastDevice = null;
    pad?.disconnect();
  });
  $('btn-reconnect').addEventListener('click', () => lastDevice && attach(lastDevice).catch(fail));
  $('btn-forget').addEventListener('click', () => {
    lastDevice = null;
    showView('connect');
  });
  for (const b of $('modes').children) b.addEventListener('click', () => pad?.setMode(b.dataset.mode).catch(fail));

  $('log-card').addEventListener('toggle', () => $('log-card').open && renderLog());
  $('log-verbose').addEventListener('change', renderLog);
  $('btn-clearlog').addEventListener('click', () => {
    logLines.length = 0;
    renderLog();
  });
  $('btn-copylog').addEventListener('click', async () => {
    const text = logLines.map((l) => l.text).join('\n');
    try {
      await navigator.clipboard.writeText(`${pad ? `${pad.name} (${pad.protocol})\n` : ''}${navigator.userAgent}\n\n${text}`);
      toast('Log copied.');
    } catch {
      toast('Could not copy. Select the text and copy it manually.');
    }
  });

  document.addEventListener('keydown', (e) => {
    if (!pad || e.target.closest('input, select, textarea')) return;
    if (e.key === ' ') {
      if (e.target.closest('button, summary')) return; // let Space press the focused control
      e.preventDefault();
      toggleStart();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      changeTarget(target + settings.step);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      changeTarget(target - settings.step);
    } else if (e.key === 'Escape') {
      pad.stop().catch(fail);
    }
  });

  // ?demo or ?demo=ftms opens the simulator straight away (handy for screenshots).
  const demo = new URLSearchParams(location.search).get('demo');
  if (demo !== null) connectDemo(demo === 'ftms' ? 'ftms' : 'wilink');
}

init();
