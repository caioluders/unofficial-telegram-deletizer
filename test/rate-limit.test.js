import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequestGate, floodWaitSeconds, MIN_REQUEST_GAP_MS, HISTORY_REQUEST_GAP_MS, RECOVERY_SUCCESSES } from '../src/rate-limit.js';

function clock() {
  let time = 0;
  return {
    now: () => time,
    waits: [],
    async wait(ms, signal) { signal?.throwIfAborted(); this.waits.push(ms); time += ms; },
    advance(ms) { time += ms; },
  };
}
function gateWithClock(c, options = {}) {
  return createRequestGate({ now: c.now, wait: c.wait.bind(c), ...options });
}
const flood = seconds => Object.assign(new Error('Rate limited'), { errorMessage: 'FLOOD_WAIT', seconds });

test('serializes concurrently queued reads and writes with a gap after each response', async () => {
  const c = clock(); const gate = gateWithClock(c); const starts = [];
  const op = async () => { starts.push(c.now()); c.advance(100); return starts.length; };
  assert.deepEqual(await Promise.all([gate.run(op), gate.run(op, { minGapMs: HISTORY_REQUEST_GAP_MS, RECOVERY_SUCCESSES }), gate.run(op)]), [1, 2, 3]);
  assert.deepEqual(starts, [0, 100 + MIN_REQUEST_GAP_MS, 200 + MIN_REQUEST_GAP_MS + HISTORY_REQUEST_GAP_MS]);
});

test('history pages cannot run back-to-back', async () => {
  const c = clock(); const gate = gateWithClock(c); const starts = [];
  for (let i = 0; i < 3; i++) await gate.run(async () => starts.push(c.now()), { minGapMs: HISTORY_REQUEST_GAP_MS, RECOVERY_SUCCESSES });
  assert.deepEqual(starts, [0, 3000, 6000]);
});

test('honors FloodWait plus margin, counts down, and automatically retries the same operation', async () => {
  const c = clock(); const states = []; const saved = []; const starts = [];
  const gate = gateWithClock(c, { onWait: state => states.push(state), saveState: async state => saved.push(state) });
  const result = await gate.run(async () => { starts.push(c.now()); if (starts.length === 1) throw flood(7); return 'continued'; });
  assert.equal(result, 'continued');
  assert.deepEqual(starts, [0, 12000]);
  assert.deepEqual(saved, [{ cooldownUntil: 12000, gapMs: 6000 }]);
  assert.equal(states.find(Boolean).seconds, 12);
  assert.equal(states.filter(Boolean).at(-1).seconds, 1);
  assert.equal(states.at(-1), null);
  await gate.run(async () => starts.push(c.now()));
  assert.equal(starts.at(-1), 18000);
});

test('Stop interrupts a cooldown without a retry; a new gate restores the saved deadline', async () => {
  const c = clock(); const stop = new AbortController(); let saved; let attempts = 0;
  const gate = gateWithClock(c, {
    saveState: async state => { saved = state; },
    wait: async (ms, signal) => { await c.wait(ms, signal); stop.abort(); },
  });
  await assert.rejects(gate.run(async () => { attempts++; throw flood(7); }, { signal: stop.signal }), { name: 'AbortError' });
  assert.equal(attempts, 1);
  assert.equal(c.now(), 1000);
  const restored = gateWithClock(c, { loadState: async () => saved });
  await restored.run(async () => { attempts++; assert.equal(c.now(), 12000); });
  assert.equal(attempts, 2);
});

test('a stopped run cannot skip the cooldown by starting another action in the same tab', async () => {
  const c = clock(); const stop = new AbortController(); let once = true;
  const gate = gateWithClock(c, { wait: async (ms, signal) => {
    await c.wait(ms, signal); if (once) { once = false; stop.abort(); }
  } });
  await assert.rejects(gate.run(async () => { throw flood(4); }, { signal: stop.signal }), { name: 'AbortError' });
  await gate.run(async () => assert.equal(c.now(), 9000));
});

test('repeated FloodWaits increase pacing and honor each new server duration', async () => {
  const c = clock(); const saved = []; const starts = []; const waits = []; let attempts = 0;
  const gate = gateWithClock(c, { saveState: async state => saved.push(state), onWait: state => { if (state) waits.push(state.seconds); } });
  await gate.run(async () => { starts.push(c.now()); if (attempts++ < 2) throw flood(1); });
  assert.equal(attempts, 3);
  assert.deepEqual(saved.map(s => s.gapMs), [6000, 12000]);
  assert.ok(c.now() >= saved.at(-1).cooldownUntil);
  assert.deepEqual(starts, [0, 6000, 18000]);
  assert.equal(waits.at(-1), 1);
});

test('long Telegram waits are split into bounded timer chunks', async () => {
  const stop = new AbortController(); const waits = [];
  const gate = createRequestGate({ now: () => 0, wait: async ms => { waits.push(ms); stop.abort(); } });
  await assert.rejects(gate.run(async () => { throw flood(3000000); }, { signal: stop.signal }), { name: 'AbortError' });
  assert.deepEqual(waits, [1000]);
});

test('unsupported or malformed errors are surfaced without retry', async () => {
  for (const error of [{ errorMessage: 'PEER_FLOOD' }, { errorMessage: 'FLOOD_WAIT' }, { errorMessage: 'FLOOD_WAIT', seconds: -1 }, new Error('Disconnected')]) {
    let calls = 0; const gate = gateWithClock(clock());
    await assert.rejects(gate.run(async () => { calls++; throw error; }));
    assert.equal(calls, 1);
  }
});

test('understands suffix and premium wait errors without guessing durations', () => {
  assert.equal(floodWaitSeconds({ errorMessage: 'FLOOD_WAIT_123' }), 123);
  assert.equal(floodWaitSeconds({ errorMessage: 'FLOOD_PREMIUM_WAIT', seconds: 10 }), 10);
  assert.equal(floodWaitSeconds({ errorMessage: 'FLOOD_PREMIUM_WAIT_9' }), 9);
  assert.equal(floodWaitSeconds({ errorMessage: 'FLOOD_WAIT', seconds: 0 }), 0);
  assert.equal(floodWaitSeconds({ errorMessage: 'SLOWMODE_WAIT_10' }), null);
});

test('Stop after a deletion was sent preserves an acknowledged success', async () => {
  const stop = new AbortController(); const gate = gateWithClock(clock());
  assert.equal(await gate.run(async () => { stop.abort(); return 'accepted'; }, { signal: stop.signal }), 'accepted');
});

test('a pre-cancelled queued operation never executes', async () => {
  const stop = new AbortController(); stop.abort(); const gate = gateWithClock(clock()); let calls = 0;
  await assert.rejects(gate.run(async () => calls++, { signal: stop.signal }), { name: 'AbortError' });
  assert.equal(calls, 0);
});

test('history spacing does not force a deletion to wait for the next history slot', async () => {
  const c = clock(); const gate = gateWithClock(c); const starts = [];
  for (let i = 0; i < 3; i++) {
    await gate.run(async () => starts.push(['history', c.now()]), { lane: 'history', minGapMs: HISTORY_REQUEST_GAP_MS });
    await gate.run(async () => starts.push(['delete', c.now()]));
  }
  assert.deepEqual(starts, [['history', 0], ['delete', 1000], ['history', 3000], ['delete', 4000], ['history', 6000], ['delete', 7000]]);
});

test('5000-message read/delete simulation uses 148 seconds of pacing rather than the previous 421.5', async () => {
  const c = clock(); const gate = gateWithClock(c);
  for (let i = 0; i < 50; i++) {
    await gate.run(async () => {}, { lane: 'history', minGapMs: HISTORY_REQUEST_GAP_MS });
    await gate.run(async () => {});
  }
  assert.equal(c.now(), 148000);
});

test('a restored slowdown recovers gradually after ten successes, with persisted reductions', async () => {
  const c = clock(); const saved = [];
  const gate = gateWithClock(c, { loadState: async () => ({ gapMs: 60000, cooldownUntil: 0 }), saveState: async state => saved.push(state) });
  for (let i = 0; i < RECOVERY_SUCCESSES * 6; i++) await gate.run(async () => {});
  assert.deepEqual(saved.map(s => s.gapMs), [30000, 15000, 7500, 3750, 1875, 1000]);
});

test('a new flood resets recovery and its cooldown applies across request lanes', async () => {
  const c = clock(); const saved = []; let failed = false;
  const gate = gateWithClock(c, { loadState: async () => ({ gapMs: 6000 }), saveState: async state => saved.push(state) });
  for (let i = 0; i < RECOVERY_SUCCESSES - 1; i++) await gate.run(async () => {});
  await gate.run(async () => { if (!failed) { failed = true; throw flood(7); } }, { lane: 'history', minGapMs: HISTORY_REQUEST_GAP_MS });
  const afterFlood = c.now();
  assert.deepEqual(saved.map(s => s.gapMs), [12000]);
  await gate.run(async () => assert.ok(c.now() >= afterFlood + 12000));
  assert.deepEqual(saved.map(s => s.gapMs), [12000]);
});

test('failed persistence while reducing pacing does not turn an acknowledged deletion into failure', async () => {
  const c = clock(); const gate = gateWithClock(c, { loadState: async () => ({ gapMs: 6000 }), saveState: async () => { throw new Error('Storage unavailable'); } });
  for (let i = 0; i < RECOVERY_SUCCESSES - 1; i++) await gate.run(async () => {});
  assert.equal(await gate.run(async () => 'accepted'), 'accepted');
});

test('request state reports restored cooldown and latency without another network operation',async()=>{
 let time=1000,loads=0,calls=0;
 const gate=createRequestGate({now:()=>time,loadState:async()=>{loads++;return{gapMs:6000,cooldownUntil:2000};},wait:async ms=>{time+=ms;}});
 assert.equal((await gate.getState()).cooldownUntil,2000);
 await gate.run(async()=>{calls++;time+=250;},{lane:'history',minGapMs:3000});
 const state=await gate.getState();assert.equal(state.latencyMs,250);assert.equal(state.samples,1);assert.equal(state.gapMs,6000);assert.equal(state.historyNextAllowedAt,5250);assert.equal(loads,1);assert.equal(calls,1);
});
