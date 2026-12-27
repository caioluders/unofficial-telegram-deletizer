import { checkpoint, sleep } from './util.js';

// Conservative application defaults, not advertised Telegram quotas.
export const MIN_REQUEST_GAP_MS = 1000;
export const HISTORY_REQUEST_GAP_MS = 3000;
export const FLOOD_BUFFER_MS = 5000;
export const RECOVERY_SUCCESSES = 10;
const MIN_FLOOD_GAP_MS = 6000;
const MAX_ADAPTIVE_GAP_MS = 60000;

export function floodWaitSeconds(error) {
  const match = /^FLOOD_(?:PREMIUM_)?WAIT(?:_(\d+))?$/.exec(error?.errorMessage || '');
  if (!match) return null;
  const seconds = Number(error.seconds ?? match[1]);
  return Number.isSafeInteger(seconds) && seconds >= 0 && seconds <= 2147483647 ? seconds : null;
}

export function createRequestGate({
  onWait = () => {}, now = Date.now, wait = sleep,
  loadState = async () => undefined, saveState = async () => {},
} = {}) {
  let gapMs = MIN_REQUEST_GAP_MS;
  let cooldownUntil = 0;
  let nextAllowedAt = 0;
  const laneNext = new Map();
  let successes = 0;
  let tail = Promise.resolve();
  let loaded;
  let latencyMs = 0, samples = 0;

  async function restore() {
    const state = await loadState();
    if (Number.isFinite(state?.cooldownUntil) && state.cooldownUntil > now()) cooldownUntil = state.cooldownUntil;
    if (Number.isFinite(state?.gapMs)) gapMs = Math.max(MIN_REQUEST_GAP_MS, Math.min(MAX_ADAPTIVE_GAP_MS, state.gapMs));
  }

  async function waitForSlot(signal, lane) {
    let reportCooldown = false;
    try {
      for (;;) {
        checkpoint(signal);
        const current = now();
        const until = Math.max(cooldownUntil, nextAllowedAt, laneNext.get(lane) || 0);
        const delay = until - current;
        if (delay <= 0) return;
        reportCooldown ||= cooldownUntil > current;
        if (reportCooldown) onWait({
          until, seconds: Math.ceil(delay / 1000), gapMs,
        });
        // Chunk long waits: browser timers overflow above ~24.8 days.
        await wait(Math.min(delay, 1000), signal);
      }
    } finally { onWait(null); }
  }

  async function execute(operation, { signal, minGapMs = MIN_REQUEST_GAP_MS, lane = 'default' } = {}) {
    checkpoint(signal);
    loaded ??= restore();
    await loaded;
    for (;;) {
      await waitForSlot(signal, lane);
      checkpoint(signal);
      try {
        const started = now();
        const result = await operation();
        const duration = Math.max(0, now() - started);
        latencyMs = samples ? latencyMs * 0.8 + duration * 0.2 : duration;
        samples++;
        successes++;
        if (successes >= RECOVERY_SUCCESSES) {
          successes = 0;
          if (gapMs > MIN_REQUEST_GAP_MS) {
            gapMs = Math.max(MIN_REQUEST_GAP_MS, Math.ceil(gapMs / 2));
            // A persistence failure must not discard an acknowledged deletion.
            // The old saved pace stays conservative on reload.
            await saveState({ cooldownUntil, gapMs }).catch(() => {});
          }
        }
        nextAllowedAt = now() + gapMs;
        laneNext.set(lane, now() + minGapMs);
        // Do not discard an acknowledged deletion if Stop was pressed in flight.
        return result;
      } catch (error) {
        nextAllowedAt = now() + gapMs;
        laneNext.set(lane, now() + minGapMs);
        const seconds = floodWaitSeconds(error);
        if (seconds === null) throw error;
        successes = 0;
        gapMs = Math.min(MAX_ADAPTIVE_GAP_MS, Math.max(MIN_FLOOD_GAP_MS, gapMs * 2));
        nextAllowedAt = now() + gapMs;
        cooldownUntil = Math.max(cooldownUntil, now() + seconds * 1000 + FLOOD_BUFFER_MS);
        // Retain the deadline even when Stop is pressed or this tab is reloaded.
        await saveState({ cooldownUntil, gapMs });
        checkpoint(signal);
      }
    }
  }

  return {
    async getState() {
      loaded ??= restore();
      await loaded;
      return { gapMs, cooldownUntil, nextAllowedAt, historyNextAllowedAt: laneNext.get('history') || 0, latencyMs, samples };
    },
    run(operation, options) {
      // A single queue covers reads and writes; no parallel retry bursts.
      const result = tail.then(() => execute(operation, options));
      tail = result.catch(() => {});
      return result;
    },
  };
}
