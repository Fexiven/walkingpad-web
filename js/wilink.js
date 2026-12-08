// Legacy KingSmith "WiLink" protocol (GATT service 0xFE00).
// Used by WalkingPad A1 / A1 Pro / C1 / R1 and other pads whose Bluetooth module
// is a WiLink WLT8266 bridge. Frame layout and opcodes follow ph4-walkingpad (MIT).
//
//   app -> pad (write 0xFE02):  F7 <cmd> <args…> <sum of cmd+args & 0xFF> FD
//   pad -> app (notify 0xFE01): F8 A2 … current status, F8 A7 … last record

import { Pad, sleep, toBytes, writeChar, clamp, round1 } from './util.js';

export const WILINK_SERVICE = 0xfe00;
const NOTIFY_CHAR = 0xfe01;
const WRITE_CHAR = 0xfe02;

export const MODE = { AUTO: 0, MANUAL: 1, STANDBY: 2 };
const MODE_NAME = { 0: 'auto', 1: 'manual', 2: 'standby' };

// The pad drops commands that arrive too close together (ph4 uses 0.69 s).
const MIN_GAP_MS = 700;
const POLL_MS = 1000;

export function buildFrame(body) {
  const out = new Uint8Array(body.length + 3);
  out[0] = 0xf7;
  out.set(body, 1);
  out[out.length - 2] = body.reduce((s, b) => s + b, 0) & 0xff;
  out[out.length - 1] = 0xfd;
  return out;
}

export const commands = {
  askStats: () => buildFrame([0xa2, 0x00, 0x00]),
  setSpeed: (kmh) => buildFrame([0xa2, 0x01, clamp(Math.round(kmh * 10), 0, 255)]),
  setMode: (mode) => buildFrame([0xa2, 0x02, mode]),
  startBelt: () => buildFrame([0xa2, 0x04, 0x01]),
};

const be24 = (u, i) => (u[i] << 16) | (u[i + 1] << 8) | u[i + 2];

export function parseFrame(u) {
  if (u.length >= 17 && u[0] === 0xf8 && u[1] === 0xa2) {
    return {
      type: 'status',
      beltState: u[2],
      speed: u[3] / 10,
      mode: u[4],
      timeS: be24(u, 5),
      distanceKm: be24(u, 8) / 100,
      steps: be24(u, 11),
      appSpeed: u[14],
      button: u[16],
    };
  }
  if (u.length >= 17 && u[0] === 0xf8 && u[1] === 0xa7) {
    return { type: 'record', timeS: be24(u, 8), distanceKm: be24(u, 11) / 100, steps: be24(u, 14) };
  }
  return null;
}

function beltStateName(raw, halting) {
  if (raw.mode === MODE.STANDBY) return 'standby';
  switch (raw.beltState) {
    case 1:
      return halting && raw.speed > 0 ? 'stopping' : 'running';
    case 9:
      return 'starting';
    case 5:
      return 'standby';
    default:
      return 'stopped';
  }
}

export class WilinkPad extends Pad {
  static SERVICE = WILINK_SERVICE;
  protocol = 'WiLink';

  static async open(device, service, opts = {}) {
    const notifyChar = await service.getCharacteristic(NOTIFY_CHAR);
    const writeChar = await service.getCharacteristic(WRITE_CHAR);
    return new WilinkPad(device, notifyChar, writeChar, opts);
  }

  #queue = Promise.resolve();
  #pending = 0;
  #lastWrite = 0;
  #pollTimer = null;
  #buf = new Uint8Array(0);
  #pendingSpeed = null;
  #halting = false; // stop sent, belt still running down

  constructor(device, notifyChar, writeChar, opts = {}) {
    super(device);
    this.notifyChar = notifyChar;
    this.writeChar = writeChar;
    this.gapMs = opts.gapMs ?? MIN_GAP_MS;
    this.pollMs = opts.pollMs ?? POLL_MS;
    this.raw = null;
    this.capabilities = { pause: false, modes: true, minSpeed: 0.5, maxSpeed: 6.0, step: 0.1 };
    this._onNotify = (e) => this.#onNotify(toBytes(e.target.value));
  }

  async init() {
    this.notifyChar.addEventListener('characteristicvaluechanged', this._onNotify);
    await this.notifyChar.startNotifications();
    this.#pollTimer = setInterval(() => this.#poll(), this.pollMs);
    this.#poll();
  }

  cleanup() {
    clearInterval(this.#pollTimer);
    this.notifyChar.removeEventListener('characteristicvaluechanged', this._onNotify);
  }

  #write(bytes, note, quiet = false) {
    this.#pending++;
    const run = this.#queue.then(async () => {
      const wait = this.#lastWrite + this.gapMs - Date.now();
      if (wait > 0) await sleep(wait);
      if (this.closed) throw new Error('Disconnected');
      this.log('tx', bytes, note, quiet);
      try {
        await writeChar(this.writeChar, bytes);
      } finally {
        this.#lastWrite = Date.now();
      }
    });
    run.finally(() => this.#pending--).catch(() => {});
    this.#queue = run.catch(() => {});
    return run;
  }

  #poll() {
    if (this.closed || this.#pending > 0) return;
    this.#write(commands.askStats(), 'ask stats', true).catch((e) => this.emit('error', e));
  }

  #onNotify(chunk) {
    // Status frames fit in one notification, but reassemble just in case.
    let u = chunk;
    if (this.#buf.length) {
      u = new Uint8Array(this.#buf.length + chunk.length);
      u.set(this.#buf);
      u.set(chunk, this.#buf.length);
    }
    if (u[0] === 0xf8 && u[u.length - 1] !== 0xfd && u.length < 64) {
      this.#buf = u;
      return;
    }
    this.#buf = new Uint8Array(0);

    const msg = parseFrame(u);
    this.log('rx', u, msg ? msg.type : 'unknown', msg?.type === 'status');
    if (!msg || msg.type !== 'status') return;

    this.raw = msg;
    if (msg.speed === 0 || msg.beltState !== 1) this.#halting = false;
    const state = beltStateName(msg, this.#halting);
    this.setStatus({
      speed: msg.speed,
      state,
      mode: MODE_NAME[msg.mode] ?? null,
      timeS: msg.timeS,
      distanceKm: msg.distanceKm,
      steps: msg.steps,
      kcal: null,
    });

    if (this.#pendingSpeed != null && state === 'running') {
      const s = this.#pendingSpeed;
      this.#pendingSpeed = null;
      if (Math.abs(s - msg.speed) >= 0.05) this.setSpeed(s).catch((e) => this.emit('error', e));
    }
  }

  get running() {
    return this.status?.state === 'running';
  }

  async start(speed) {
    if (this.raw?.beltState === 1) {
      // Still running down after a pause: just speed back up.
      this.#halting = false;
      await this.#write(commands.setSpeed(speed || 2), `speed ${(speed || 2).toFixed(1)} km/h`);
      return;
    }
    if (this.raw?.mode !== MODE.MANUAL) await this.#write(commands.setMode(MODE.MANUAL), 'mode: manual');
    await this.#write(commands.startBelt(), 'start belt');
    if (speed) this.#pendingSpeed = speed;
  }

  async setSpeed(kmh) {
    const s = round1(clamp(kmh, this.capabilities.minSpeed, this.capabilities.maxSpeed));
    if (!this.running) {
      this.#pendingSpeed = s;
      return;
    }
    await this.#write(commands.setSpeed(s), `speed ${s.toFixed(1)} km/h`);
  }

  /** WiLink has no real pause: the belt stops and the app keeps the session. */
  async pause() {
    this.#pendingSpeed = null;
    this.#halting = true;
    await this.#write(commands.setSpeed(0), 'stop belt');
  }

  async stop() {
    return this.pause();
  }

  async setMode(name) {
    const m = { auto: MODE.AUTO, manual: MODE.MANUAL, standby: MODE.STANDBY }[name];
    if (m === undefined) throw new Error(`Unknown mode ${name}`);
    await this.#write(commands.setMode(m), `mode: ${name}`);
  }
}
