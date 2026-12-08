import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commands, parseFrame, buildFrame } from '../js/wilink.js';
import { parseTreadmillData } from '../js/ftms.js';
import { openPad } from '../js/connection.js';
import { createWilinkSim, createFtmsSim } from '../js/sim.js';
import { sleep } from '../js/util.js';

const bytes = (u) => Array.from(u);

test('WiLink frames match ph4-walkingpad byte for byte', () => {
  assert.deepEqual(bytes(commands.askStats()), [247, 162, 0, 0, 162, 253]);
  assert.deepEqual(bytes(commands.startBelt()), [247, 162, 4, 1, 167, 253]);
  assert.deepEqual(bytes(commands.setMode(1)), [247, 162, 2, 1, 165, 253]);
  assert.deepEqual(bytes(commands.setSpeed(3.0)), [247, 162, 1, 30, 193, 253]);
  assert.deepEqual(bytes(commands.setSpeed(0)), [247, 162, 1, 0, 163, 253]);
});

test('WiLink status frame parses', () => {
  const f = buildFrame([0xa2, 1, 35, 1, 0, 0x01, 0x2c, 0, 0, 0x7d, 0, 0x01, 0xf4, 35, 0, 0]);
  f[0] = 0xf8;
  const m = parseFrame(f);
  assert.equal(m.type, 'status');
  assert.equal(m.beltState, 1);
  assert.equal(m.speed, 3.5);
  assert.equal(m.mode, 1);
  assert.equal(m.timeS, 300);
  assert.equal(m.distanceKm, 1.25);
  assert.equal(m.steps, 500);
  assert.equal(parseFrame(Uint8Array.from([0xf7, 0xa2, 0, 0, 0xa2, 0xfd])), null);
});

test('FTMS treadmill data parses KingSmith frames', () => {
  // flags: distance | energy | elapsed | KS steps
  const u = Uint8Array.from([0x84, 0x24, 0x90, 0x01, 0xe8, 0x03, 0x00, 0x2a, 0x00, 0, 0, 0, 0x2c, 0x01, 0xd0, 0x07, 0]);
  const d = parseTreadmillData(u);
  assert.equal(d.speed, 4.0);
  assert.equal(d.distanceKm, 1.0);
  assert.equal(d.kcal, 42);
  assert.equal(d.timeS, 300);
  assert.equal(d.steps, 2000);
  // truncated frame: stop instead of reading garbage
  const t = parseTreadmillData(Uint8Array.from([0x04, 0x04, 0x00, 0x00, 0x10]));
  assert.equal(t.distanceKm, null);
});

async function waitFor(pad, pred, ms = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (pad.status && pred(pad.status)) return pad.status;
    await sleep(50);
  }
  throw new Error(`timeout, last status ${JSON.stringify(pad.status)}`);
}

test('WiLink driver: standby -> manual -> start -> speed -> stop against the simulator', async () => {
  const device = createWilinkSim({ fast: true });
  const pad = await openPad(device, { driverOpts: { gapMs: 60, pollMs: 120 } });
  assert.equal(pad.protocol, 'WiLink');
  await pad.init();
  await waitFor(pad, (s) => s.state === 'standby');
  await pad.start(3.5);
  await waitFor(pad, (s) => s.state === 'running' && s.speed === 3.5);
  assert.equal(device.sim.state.mode, 1, 'switched to manual mode');
  await pad.setSpeed(4.2);
  await waitFor(pad, (s) => s.speed === 4.2);
  await pad.stop();
  const s = await waitFor(pad, (st) => st.state === 'stopped' && st.speed === 0);
  assert.ok(s.distanceKm >= 0 && s.timeS > 0, 'counters ran');
  pad.disconnect();
  assert.equal(device.gatt.connected, false);
});

test('FTMS driver: start -> speed -> pause -> resume -> stop against the simulator', async () => {
  const device = createFtmsSim({ fast: true });
  const pad = await openPad(device, { driverOpts: { subscribeDelayMs: 5 } });
  assert.equal(pad.protocol, 'FTMS');
  await pad.init();
  assert.equal(pad.capabilities.maxSpeed, 6.0);
  await pad.start(4.0);
  await waitFor(pad, (s) => s.state === 'running' && s.speed === 4.0);
  await pad.pause();
  await waitFor(pad, (s) => s.state === 'paused');
  const before = pad.status.timeS;
  await pad.start();
  await waitFor(pad, (s) => s.state === 'running');
  assert.ok(pad.status.timeS >= before, 'resume keeps counters');
  await pad.stop();
  await waitFor(pad, (s) => s.state === 'stopped');
  pad.disconnect();
});

test('FTMS speed above the pad range is clamped', async () => {
  const device = createFtmsSim({ fast: true });
  const pad = await openPad(device, { driverOpts: { subscribeDelayMs: 5 } });
  await pad.init();
  await pad.start();
  await waitFor(pad, (s) => s.state === 'running');
  await pad.setSpeed(9.9);
  await waitFor(pad, (s) => s.speed === 6.0);
  pad.disconnect();
});
