// Simulated pads for the demo mode and the tests. They implement just enough of
// the Web Bluetooth object model (device -> gatt -> service -> characteristic)
// and answer at the byte level, so the real protocol drivers run unchanged.

import { buildFrame } from './wilink.js';

const notFound = (what) => {
  const e = new Error(`${what} not found`);
  e.name = 'NotFoundError';
  return e;
};

class FakeChar extends EventTarget {
  constructor(uuid, properties, { onWrite, onRead } = {}) {
    super();
    this.uuid = uuid;
    this.properties = properties;
    this.onWrite = onWrite;
    this.onRead = onRead;
    this.notifying = false;
    this.value = null;
  }
  async startNotifications() {
    this.notifying = true;
    return this;
  }
  async stopNotifications() {
    this.notifying = false;
    return this;
  }
  async writeValueWithResponse(bytes) {
    this.onWrite?.(Uint8Array.from(bytes));
  }
  async writeValueWithoutResponse(bytes) {
    this.onWrite?.(Uint8Array.from(bytes));
  }
  async readValue() {
    const u = this.onRead?.() ?? new Uint8Array(0);
    return new DataView(u.buffer, u.byteOffset, u.byteLength);
  }
  notify(u) {
    if (!this.notifying) return;
    this.value = new DataView(u.buffer, u.byteOffset, u.byteLength);
    this.dispatchEvent(new Event('characteristicvaluechanged'));
  }
}

class FakeDevice extends EventTarget {
  constructor(name, services, sim) {
    super();
    this.name = name;
    this.id = `sim-${name}`;
    this.sim = sim;
    const device = this;
    this.gatt = {
      connected: false,
      async connect() {
        this.connected = true;
        sim.start();
        return this;
      },
      disconnect() {
        if (!this.connected) return;
        this.connected = false;
        sim.stop();
        device.dispatchEvent(new Event('gattserverdisconnected'));
      },
      async getPrimaryService(uuid) {
        const chars = services[uuid];
        if (!chars) throw notFound(`Service ${uuid}`);
        return {
          uuid,
          async getCharacteristic(c) {
            if (!chars[c]) throw notFound(`Characteristic ${c}`);
            return chars[c];
          },
        };
      },
    };
  }
}

/** Minimal physics shared by both simulators. */
class Belt {
  constructor(fast) {
    this.fast = fast;
    this.speed = 0;
    this.target = 0;
    this.timeS = 0;
    this.distanceM = 0;
    this.steps = 0;
    this.kcal = 0;
    this.stepAcc = 0;
  }
  reset() {
    Object.assign(this, { timeS: 0, distanceM: 0, steps: 0, kcal: 0, stepAcc: 0 });
  }
  tick(dtS) {
    const accel = 0.5 * dtS * (this.fast ? 10 : 1); // km/h per tick
    if (this.speed < this.target) this.speed = Math.min(this.target, this.speed + accel);
    else if (this.speed > this.target) this.speed = Math.max(this.target, this.speed - accel);
    this.speed = Math.round(this.speed * 100) / 100;
    if (this.speed > 0) {
      this.timeS += dtS;
      this.distanceM += (this.speed / 3.6) * dtS;
      this.stepAcc += (this.speed / 3.6 / 0.65) * dtS; // ~65 cm stride
      this.steps = Math.floor(this.stepAcc);
      this.kcal += this.speed * 0.0125 * dtS;
    }
  }
}

const be24 = (v) => [(v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff];

export function createWilinkSim({ name = 'WalkingPad (demo)', fast = false } = {}) {
  const belt = new Belt(fast);
  const st = { mode: 2, beltState: 0, startAt: 0 };
  let timer = null;
  let last = 0;

  const statusFrame = () => {
    const body = [
      0xa2,
      st.beltState,
      Math.round(belt.speed * 10),
      st.mode,
      ...be24(Math.floor(belt.timeS)),
      ...be24(Math.floor(belt.distanceM / 10)),
      ...be24(belt.steps),
      Math.round(belt.target * 10),
      0x00,
      0x00,
    ];
    const f = buildFrame(body);
    f[0] = 0xf8;
    return f;
  };

  const notifyChar = new FakeChar(0xfe01, { notify: true });
  const writeChar = new FakeChar(0xfe02, { write: true, writeWithoutResponse: true }, {
    onWrite(u) {
      if (u[0] !== 0xf7 || u[u.length - 1] !== 0xfd) return;
      const sum = u.slice(1, -2).reduce((s, b) => s + b, 0) & 0xff;
      if (sum !== u[u.length - 2]) return; // bad checksum: real pad ignores it
      const [, cmd, sub, arg] = u;
      if (cmd !== 0xa2) return;
      if (sub === 0x00) setTimeout(() => notifyChar.notify(statusFrame()), 20);
      else if (sub === 0x01) {
        if (arg === 0) {
          belt.target = 0;
          if (st.beltState === 9) st.beltState = 0;
        } else if (st.beltState === 1) belt.target = arg / 10;
      } else if (sub === 0x02) {
        st.mode = arg;
        if (arg === 2) {
          belt.target = 0;
          st.beltState = 0;
        }
      } else if (sub === 0x04 && st.mode === 1 && st.beltState !== 1) {
        if (st.beltState === 0 && belt.speed === 0) belt.reset();
        st.beltState = 9; // 3-2-1 countdown on the pad
        st.startAt = Date.now() + (fast ? 300 : 3000);
      }
    },
  });

  const sim = {
    belt,
    state: st,
    start() {
      last = Date.now();
      timer = setInterval(() => {
        const now = Date.now();
        if (st.beltState === 9 && now >= st.startAt) {
          st.beltState = 1;
          belt.target = 2.0;
        }
        belt.tick((now - last) / 1000);
        if (st.beltState === 1 && belt.target === 0 && belt.speed === 0) st.beltState = 0;
        last = now;
      }, 100);
    },
    stop() {
      clearInterval(timer);
    },
  };
  return new FakeDevice(name, { 0xfe00: { 0xfe01: notifyChar, 0xfe02: writeChar } }, sim);
}

export function createFtmsSim({ name = 'KS-HD-Z1D (demo)', fast = false } = {}) {
  const belt = new Belt(fast);
  const st = { paused: false };
  let timer = null;
  let last = 0;
  let sinceData = 0;

  const data = new FakeChar(0x2acd, { notify: true });
  const status = new FakeChar(0x2ada, { notify: true });
  const range = new FakeChar(0x2ad4, { read: true }, { onRead: () => Uint8Array.from([50, 0, 0x58, 0x02, 10, 0]) });
  const cp = new FakeChar(0x2ad9, { write: true, indicate: true }, {
    onWrite(u) {
      const op = u[0];
      let result = 0x01;
      if (op === 0x07) {
        if (!st.paused && belt.speed === 0) belt.reset();
        st.paused = false;
        belt.target = Math.max(belt.target, 2.0);
        setTimeout(() => status.notify(Uint8Array.from([0x04])), 30);
      } else if (op === 0x08) {
        belt.target = 0;
        st.paused = u[1] === 0x02;
        setTimeout(() => status.notify(Uint8Array.from([0x02, u[1]])), 30);
      } else if (op === 0x02) {
        if (belt.speed === 0) result = 0x04;
        else {
          belt.target = (u[1] | (u[2] << 8)) / 100;
          setTimeout(() => status.notify(Uint8Array.from([0x05, u[1], u[2]])), 30);
        }
      } else if (op !== 0x00) result = 0x02;
      setTimeout(() => cp.notify(Uint8Array.from([0x80, op, result])), 15);
    },
  });

  const frame = () => {
    const flags = 0x0004 | 0x0080 | 0x0400 | 0x2000;
    const sp = Math.round(belt.speed * 100);
    const d = Math.round(belt.distanceM);
    const k = Math.round(belt.kcal);
    const t = Math.floor(belt.timeS);
    return Uint8Array.from([
      flags & 0xff, flags >> 8,
      sp & 0xff, sp >> 8,
      d & 0xff, (d >> 8) & 0xff, (d >> 16) & 0xff,
      k & 0xff, k >> 8, 0, 0, 0,
      t & 0xff, t >> 8,
      belt.steps & 0xff, (belt.steps >> 8) & 0xff, 0,
    ]);
  };

  const sim = {
    belt,
    state: st,
    start() {
      last = Date.now();
      timer = setInterval(() => {
        const now = Date.now();
        belt.tick((now - last) / 1000);
        sinceData += now - last;
        last = now;
        if (sinceData >= (belt.speed > 0 ? 500 : 1000) || fast) {
          sinceData = 0;
          data.notify(frame());
        }
      }, 100);
    },
    stop() {
      clearInterval(timer);
    },
  };
  return new FakeDevice(name, { 0x1826: { 0x2acd: data, 0x2ad9: cp, 0x2ada: status, 0x2ad4: range } }, sim);
}
