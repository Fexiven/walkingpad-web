// Bluetooth SIG Fitness Machine Service (0x1826), as spoken by newer KingSmith
// treadmills (KS-HD-*, KS-MC21-*, KS-SMC21C-*, ZP-ZEALR1-*, KS-AP-* / R3).
// KingSmith quirks follow mcdax/walkingpad-controller (MIT) and its protocol notes.

import { Pad, sleep, toBytes, clamp } from './util.js';

export const FTMS_SERVICE = 0x1826;
const TREADMILL_DATA = 0x2acd;
const CONTROL_POINT = 0x2ad9;
const MACHINE_STATUS = 0x2ada;
const SPEED_RANGE = 0x2ad4;
// MC-21 family: fixed vendor pre-amble written before every control point command.
const PREAMBLE_CHAR = 'd18d2c10-c44c-11e8-a355-529269fb1459';
const PREAMBLE = Uint8Array.from([0x01, 0x00, 0x0d, 0x00, 0x06, 0x0b, 0x0f, 0x0d]);

export const FTMS_NAME_PREFIXES = ['KS-HD-', 'KS-MC21-', 'KS-SMC21C-', 'ZP-ZEALR1-', 'KS-AP-'];
// These reject STOP while the belt moves: pause, wait for 0 km/h, then stop.
const PAUSE_BEFORE_STOP_PREFIXES = ['KS-AP-'];

const OP = { REQUEST_CONTROL: 0x00, SET_SPEED: 0x02, START: 0x07, STOP_PAUSE: 0x08, RESPONSE: 0x80 };
const RESULT = { SUCCESS: 0x01, OPERATION_FAILED: 0x04 };
const INDICATION_TIMEOUT_MS = 1500;

// Treadmill Data flag -> [size, field]. Instantaneous speed is always present on KingSmith.
const FIELDS = [
  [0x0002, 2], // average speed
  [0x0004, 3, 'distance'], // uint24, metres
  [0x0008, 4], // inclination + ramp angle
  [0x0010, 4], // elevation gain
  [0x0020, 1], // instantaneous pace
  [0x0040, 1], // average pace
  [0x0080, 5, 'energy'], // total kcal u16, kcal/h u16, kcal/min u8
  [0x0100, 1, 'heartRate'],
  [0x0200, 1], // MET
  [0x0400, 2, 'elapsed'], // seconds
  [0x0800, 2], // remaining time
  [0x1000, 4], // force on belt + power
  [0x2000, 3, 'steps'], // KingSmith extension: u16 steps + 1 pad byte
];

export function parseTreadmillData(u) {
  if (u.length < 4) return null;
  const dv = new DataView(u.buffer, u.byteOffset, u.byteLength);
  const flags = dv.getUint16(0, true);
  const out = { speed: dv.getUint16(2, true) / 100, distanceKm: null, kcal: null, timeS: null, steps: null, heartRate: null };
  let o = 4;
  for (const [bit, size, key] of FIELDS) {
    if (!(flags & bit)) continue;
    if (o + size > u.length) break;
    if (key === 'distance') out.distanceKm = (u[o] | (u[o + 1] << 8) | (u[o + 2] << 16)) / 1000;
    else if (key === 'energy') {
      const kcal = dv.getUint16(o, true);
      out.kcal = kcal === 0xffff ? null : kcal;
    } else if (key === 'heartRate') out.heartRate = u[o] || null;
    else if (key === 'elapsed') out.timeS = dv.getUint16(o, true);
    else if (key === 'steps') out.steps = dv.getUint16(o, true);
    o += size;
  }
  return out;
}

async function optionalChar(service, uuid) {
  try {
    return await service.getCharacteristic(uuid);
  } catch {
    return null;
  }
}

export class FtmsPad extends Pad {
  static SERVICE = FTMS_SERVICE;
  protocol = 'FTMS';

  static async open(device, service, opts = {}) {
    const chars = {
      data: await service.getCharacteristic(TREADMILL_DATA),
      cp: await service.getCharacteristic(CONTROL_POINT),
      status: await optionalChar(service, MACHINE_STATUS),
      range: await optionalChar(service, SPEED_RANGE),
      preamble: await optionalChar(service, PREAMBLE_CHAR),
    };
    return new FtmsPad(device, chars, opts);
  }

  #queue = Promise.resolve();
  #waiters = new Map(); // opcode -> resolve(result)
  #speedWaiters = [];
  #paused = false;
  #halting = false; // pause/stop in progress, belt still running down
  #lastData = 0;
  #watchdog = null;
  #listeners = [];

  constructor(device, chars, opts = {}) {
    super(device);
    this.chars = chars;
    this.subscribeDelayMs = opts.subscribeDelayMs ?? 200;
    this.indicationTimeoutMs = opts.indicationTimeoutMs ?? INDICATION_TIMEOUT_MS;
    this.speed = 0;
    this.capabilities = { pause: true, modes: false, minSpeed: 0.5, maxSpeed: 6.0, step: 0.1 };
  }

  async init() {
    const { data, cp, status, range } = this.chars;
    if (range) {
      try {
        const v = await range.readValue();
        const min = v.getUint16(0, true) / 100;
        const max = v.getUint16(2, true) / 100;
        const inc = v.getUint16(4, true) / 100;
        if (max > min) Object.assign(this.capabilities, { minSpeed: min || 0.5, maxSpeed: max, step: inc || 0.1 });
      } catch {
        /* optional */
      }
    }
    // KingSmith firmware drops CCCD writes that arrive too close together.
    const subs = [
      [status, (u) => this.#onStatus(u)],
      [cp, (u) => this.#onControlPoint(u)],
      [data, (u) => this.#onData(u)],
    ];
    for (const [char, fn] of subs) {
      if (!char) continue;
      const listener = (e) => fn(toBytes(e.target.value));
      char.addEventListener('characteristicvaluechanged', listener);
      this.#listeners.push([char, listener]);
      await char.startNotifications();
      await sleep(this.subscribeDelayMs);
    }
    await this.#command([OP.REQUEST_CONTROL], 'request control').catch(() => {});

    // Some firmware ignores the first subscription. Resubscribe if data never arrives.
    this.#watchdog = setTimeout(async () => {
      if (this.closed || this.#lastData) return;
      this.log('info', new Uint8Array(0), 'no treadmill data yet, resubscribing');
      try {
        await data.stopNotifications();
        await sleep(this.subscribeDelayMs);
        await data.startNotifications();
      } catch (e) {
        this.emit('error', e);
      }
    }, 4000);
  }

  cleanup() {
    clearTimeout(this.#watchdog);
    this.#watchdog = null;
    for (const [char, listener] of this.#listeners) char.removeEventListener('characteristicvaluechanged', listener);
    for (const resolve of this.#waiters.values()) resolve(null);
    this.#waiters.clear();
    for (const w of this.#speedWaiters) w.resolve(false);
    this.#speedWaiters = [];
  }

  /** Serialised control point write. Resolves with the result code, or null if no indication came. */
  #command(bytes, note) {
    const run = this.#queue.then(async () => {
      if (this.closed) throw new Error('Disconnected');
      const u = Uint8Array.from(bytes);
      if (this.chars.preamble) {
        this.log('tx', PREAMBLE, 'vendor pre-amble', true);
        await this.chars.preamble.writeValueWithResponse(PREAMBLE).catch(() => {});
      }
      const op = u[0];
      const result = new Promise((resolve) => {
        const timer = setTimeout(() => {
          if (this.#waiters.get(op) === done) this.#waiters.delete(op);
          resolve(null);
        }, this.indicationTimeoutMs);
        const done = (code) => {
          clearTimeout(timer);
          resolve(code);
        };
        this.#waiters.set(op, done);
      });
      this.log('tx', u, note);
      await this.chars.cp.writeValueWithResponse(u);
      return result;
    });
    this.#queue = run.catch(() => {});
    return run;
  }

  #onControlPoint(u) {
    if (u[0] !== OP.RESPONSE) return;
    const names = { 1: 'success', 2: 'not supported', 3: 'invalid parameter', 4: 'operation failed', 5: 'control not permitted' };
    this.log('rx', u, `response: ${names[u[2]] ?? u[2]}`);
    const resolve = this.#waiters.get(u[1]);
    if (resolve) {
      this.#waiters.delete(u[1]);
      resolve(u[2]);
    }
  }

  #onStatus(u) {
    const op = u[0];
    let note = `machine status 0x${op.toString(16)}`;
    if (op === 0x02) {
      this.#paused = u[1] === 0x02;
      this.#halting = true;
      note = this.#paused ? 'paused' : 'stopped';
    } else if (op === 0x03) {
      this.#paused = false;
      note = 'stopped by safety key';
    } else if (op === 0x04) {
      this.#paused = false;
      this.#halting = false;
      note = 'started';
    } else if (op === 0x05 && u.length >= 3) {
      note = `target speed ${((u[1] | (u[2] << 8)) / 100).toFixed(1)} km/h`;
    }
    this.log('rx', u, note);
    if (this.status) this.#publish(this.status);
  }

  #onData(u) {
    const d = parseTreadmillData(u);
    this.log('rx', u, 'treadmill data', true);
    if (!d) return;
    this.#lastData = Date.now();
    this.speed = d.speed;
    if (d.speed === 0) this.#halting = false;
    this.#publish(d);
    this.#speedWaiters = this.#speedWaiters.filter((w) => {
      if (!w.pred(d.speed)) return true;
      w.resolve(true);
      return false;
    });
  }

  #publish(d) {
    const state = d.speed > 0 ? (this.#halting ? 'stopping' : 'running') : this.#paused ? 'paused' : 'stopped';
    this.setStatus({
      speed: d.speed,
      state,
      mode: null,
      timeS: d.timeS,
      distanceKm: d.distanceKm,
      steps: d.steps,
      kcal: d.kcal,
      heartRate: d.heartRate ?? null,
    });
  }

  #waitForSpeed(pred, timeoutMs) {
    if (pred(this.speed)) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.#speedWaiters = this.#speedWaiters.filter((x) => x !== w);
        resolve(false);
      }, timeoutMs);
      const w = {
        pred,
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
      };
      this.#speedWaiters.push(w);
    });
  }

  get running() {
    return this.speed > 0 && !this.#paused;
  }

  async start(speed) {
    this.#halting = false;
    await this.#command([OP.START], 'start / resume');
    // Sending a speed during spin-up crashes the link on KingSmith firmware: wait for motion first.
    const moving = await this.#waitForSpeed((s) => s > 0, 15000);
    if (!moving) throw new Error('The belt did not start. Is the pad awake and the safety key in?');
    if (speed) await this.setSpeed(speed);
  }

  async setSpeed(kmh) {
    if (!(this.speed > 0)) return; // applied on the next start()
    const { minSpeed, maxSpeed, step } = this.capabilities;
    const s = clamp(Math.round(kmh / step) * step, minSpeed, maxSpeed);
    const raw = Math.round(s * 100);
    await this.#command([OP.SET_SPEED, raw & 0xff, raw >> 8], `speed ${s.toFixed(1)} km/h`);
  }

  async pause() {
    this.#halting = true;
    await this.#command([OP.STOP_PAUSE, 0x02], 'pause');
  }

  async stop() {
    const pauseFirst = PAUSE_BEFORE_STOP_PREFIXES.some((p) => this.name.startsWith(p));
    if (!pauseFirst || this.speed === 0) {
      const r = await this.#command([OP.STOP_PAUSE, 0x01], 'stop');
      if (r !== RESULT.OPERATION_FAILED || this.speed === 0) return;
    }
    await this.pause();
    await this.#waitForSpeed((s) => s === 0, 20000);
    await this.#command([OP.STOP_PAUSE, 0x01], 'stop');
  }
}
