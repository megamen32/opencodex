/**
 * Passive AIMD recommendation for native Codex WebSocket sends. It NEVER admits,
 * delays, cancels, or retries traffic. Backoff time is outside a dispatch lease.
 * No request content, account ids, or unbounded event history are retained.
 */
export type ShadowOutcome = "completed" | "overload" | "interrupted" | "cancelled" | "other";
type Counters = Record<ShadowOutcome, number>;
const WINDOW_MS = 60_000;
const MIN_SAMPLE = 20;
const MAX_CAP = 256;
const MAX_MODELS = 24;
const emptyOutcomes = (): Counters => ({ completed: 0, overload: 0, interrupted: 0, cancelled: 0, other: 0 });

interface Bucket {
  active: number;
  peak: number;
  area: number;
  starts: number;
  outcomes: Counters;
  recommended: number | null;
}
function newBucket(): Bucket {
  return { active: 0, peak: 0, area: 0, starts: 0, outcomes: emptyOutcomes(), recommended: null };
}
function summarize(bucket: Bucket, elapsed: number) {
  const { completed, overload } = bucket.outcomes;
  const samples = completed + overload;
  const fraction = samples ? overload / samples : null;
  const mean = bucket.area / elapsed;
  const peak = bucket.peak;
  const observedCap = Math.max(1, Math.min(MAX_CAP, peak));
  const prior = bucket.recommended;
  let decision = "insufficient-sample";
  if (samples >= MIN_SAMPLE && peak > 0) {
    if (overload >= 3 && fraction! >= 0.1) {
      // Shadow does not apply its recommendation. Do not repeatedly halve a
      // hypothetical cap when the real workload is still above that cap.
      if (prior !== null && peak > prior) {
        decision = "overload-above-unapplied-cap";
      } else {
        bucket.recommended = Math.max(1, Math.floor(observedCap / 2));
        decision = "overload-decrease";
      }
    } else if (prior === null) {
      bucket.recommended = observedCap;
      decision = "observe-baseline";
    } else if (fraction! <= 0.02 && mean >= prior * 0.75 && peak >= prior) {
      bucket.recommended = Math.min(MAX_CAP, prior + 1);
      decision = "healthy-increase";
    } else {
      decision = "hold";
    }
  }
  return {
    active: bucket.active, peak, mean: Math.round(mean * 100) / 100,
    starts: bucket.starts, outcomes: { ...bucket.outcomes },
    completedPerMinute: Math.round(completed * 60_000 / elapsed * 100) / 100,
    overloadFraction: fraction === null ? null : Math.round(fraction * 10000) / 10000,
    capacitySamples: samples, recommended: bucket.recommended, decision,
  };
}
export function createAdaptiveConcurrencyShadow(
  now = () => performance.now(),
  emit: (snapshot: Record<string, unknown>) => void = snapshot =>
    console.info("[ocx-adaptive-shadow] " + JSON.stringify(snapshot)),
) {
  const global = newBucket();
  const models = new Map<string, Bucket>();
  let windowStart: number | undefined;
  let last: number | undefined;
  function advance(t: number) {
    if (windowStart === undefined || last === undefined) {
      windowStart = last = t;
      return;
    }
    const delta = Math.max(0, t - last);
    last = Math.max(last, t);
    const buckets = [global, ...models.values()];
    for (const bucket of buckets) bucket.area += bucket.active * delta;
    const elapsed = last - windowStart;
    if (elapsed < WINDOW_MS) return;
    if (global.peak || global.starts || Object.values(global.outcomes).some(Boolean)) {
      const snapshot = {
        mode: "shadow", scope: "canonical-openai-websocket", windowMs: Math.round(elapsed),
        provider: summarize(global, elapsed),
        models: Object.fromEntries([...models].filter(([, bucket]) =>
          bucket.peak || bucket.starts || Object.values(bucket.outcomes).some(Boolean)
        ).map(([model, bucket]) => [model, summarize(bucket, elapsed)])),
      };
      // An observation sink must not be able to alter a request's outcome.
      try { emit(snapshot); } catch { /* best effort */ }
    }
    windowStart = last;
    for (const bucket of buckets) {
      bucket.peak = bucket.active;
      bucket.area = bucket.starts = 0;
      bucket.outcomes = emptyOutcomes();
    }
  }
  return {
    start(model: string | undefined): (outcome: ShadowOutcome) => void {
      advance(now());
      // Only canonical-looking model labels, and at most 24 named buckets.
      let key = typeof model === "string" && /^gpt-[a-z0-9.-]{1,60}$/.test(model) ? model : "other";
      if (!models.has(key) && models.size >= MAX_MODELS) key = "other";
      let bucket = models.get(key);
      if (!bucket) { bucket = newBucket(); models.set(key, bucket); }
      for (const b of [global, bucket]) {
        b.active++;
        b.starts++;
        b.peak = Math.max(b.peak, b.active);
      }
      let done = false;
      return outcome => {
        if (done) return;
        done = true;
        advance(now());
        for (const b of [global, bucket]) {
          b.active--;
          b.outcomes[outcome]++;
        }
      };
    },
  };
}
let observer: ReturnType<typeof createAdaptiveConcurrencyShadow> | undefined;
export function setAdaptiveConcurrencyShadowEnabled(enabled: boolean): void {
  if (enabled) observer ??= createAdaptiveConcurrencyShadow();
  else observer = undefined;
}
export function beginAdaptiveConcurrencyShadow(model: string | undefined): ((outcome: ShadowOutcome) => void) | undefined {
  return observer?.start(model);
}
export function classifyShadowTerminal(type: string, status: number | undefined, code: unknown): ShadowOutcome {
  if (type === "response.completed") return "completed";
  if (status === 503 || code === "server_is_overloaded" || code === "overloaded_error") return "overload";
  return "other";
}
