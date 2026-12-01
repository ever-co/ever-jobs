/**
 * Growth check for the Spec 1689 "stays linear" tests (T-3019). Test-only:
 * specs import it by relative path; no package exports it.
 *
 * A fixed millisecond budget fails when a shared CI pod is slow, not when the
 * code turns super-linear: a 40k-character Argo Space label took 1,402 ms
 * against a 1,000 ms budget on a loaded pod, in a PR that did not touch Argo
 * Space. This helper checks how the cost grows instead. It times `run` on an
 * input of size `n` and on one of size `factor × n` (the best of `runs`
 * timings each, the two sizes interleaved) and fails when
 *
 *     t(factor × n) / max(t(n), floorMs) >= maxRatio
 *
 * With the default factor 4, linear work grows about 4×, n log n about 5×
 * and quadratic work about 16×, so the default limit of 8 sits a factor of 2
 * from linear and from quadratic. A machine that is slower overall slows both
 * sizes alike and leaves the ratio where it was.
 *
 * Pick `n` so that the super-linear version the test guards against (the
 * former regex) takes at least a few milliseconds at `n` — it then fails by
 * about 16× — and still finishes in seconds at `factor × n`, so a regression
 * fails the test rather than hanging it. Linear code passes either way: when
 * its `t(n)` is under `floorMs` (1 ms by default; this keeps timer noise on a
 * sub-millisecond `t(n)` from failing it), the ratio is taken against the
 * floor, so `t(factor × n)` has `floorMs × maxRatio` (8 ms) of room.
 *
 * Clock: on Linux and macOS, the CPU time of the calling thread
 * (`process.threadCpuUsage`), which leaves out time the process spends
 * descheduled or CFS-throttled. Throttling stalls a run for up to a whole
 * 100 ms quota period and hits a long run more often than a short one, so on
 * wall time it inflates `t(factor × n)` more than `t(n)`. Windows reports
 * thread CPU time in 15.6 ms steps, so there the clock is `performance.now()`.
 * A spec can inject its own clock as `now`.
 *
 * A measurement over the limit is repeated, up to `attempts` in all, and the
 * check passes on the first one under it: one noisy measurement does not fail
 * linear code, while super-linear code exceeds the limit on every attempt.
 */

export interface LinearGrowthOptions {
  /** The smaller input size. */
  n: number;
  /** The larger input is `factor × n` (default 4). */
  factor?: number;
  /** Fail when the growth ratio reaches this (default 8). */
  maxRatio?: number;
  /** Lower bound for `t(n)` in the ratio, in ms (default 1). */
  floorMs?: number;
  /** Timings per size; the best one counts (default 3). */
  runs?: number;
  /** Measurements before failing (default 3). */
  attempts?: number;
  /** Clock in ms; defaults to thread CPU time, or wall time on Windows. */
  now?: () => number;
}

export interface LinearGrowthMeasurement {
  /** The smaller size, `n`. */
  smallSize: number;
  /** The larger size, `factor × n`. */
  largeSize: number;
  /** Best timing at `smallSize`, in ms. */
  smallMs: number;
  /** Best timing at `largeSize`, in ms. */
  largeMs: number;
  /** `largeMs / max(smallMs, floorMs)`. */
  ratio: number;
}

const DEFAULTS = { factor: 4, maxRatio: 8, floorMs: 1, runs: 3, attempts: 3 } as const;

/** Thread CPU time in ms where it is precise, wall time otherwise (`null`: no thread CPU time). */
export function defaultGrowthClock(
  platform: NodeJS.Platform = process.platform,
  threadCpuUsage: (() => NodeJS.CpuUsage) | null = typeof process.threadCpuUsage === 'function'
    ? () => process.threadCpuUsage()
    : null,
): () => number {
  if (platform === 'win32' || !threadCpuUsage) return () => performance.now();
  return () => {
    const usage = threadCpuUsage();
    return (usage.user + usage.system) / 1000;
  };
}

function bestOf(times: number[]): number {
  return Math.min(...times);
}

/** One measurement: the best of `runs` timings at each size, interleaved. */
function measureGrowth<T>(
  small: T,
  large: T,
  run: (input: T) => unknown,
  options: Required<Omit<LinearGrowthOptions, 'attempts'>>,
): LinearGrowthMeasurement {
  const { n, factor, floorMs, runs, now } = options;
  run(small); // warm-up: lazy compilation and regexp tier-up stay out of the timings
  const smallTimes: number[] = [];
  const largeTimes: number[] = [];
  for (let i = 0; i < runs; i++) {
    let started = now();
    run(small);
    smallTimes.push(now() - started);
    started = now();
    run(large);
    largeTimes.push(now() - started);
  }
  const smallMs = bestOf(smallTimes);
  const largeMs = bestOf(largeTimes);
  return {
    smallSize: n,
    largeSize: n * factor,
    smallMs,
    largeMs,
    ratio: largeMs / Math.max(smallMs, floorMs),
  };
}

function format(m: LinearGrowthMeasurement): string {
  return `n=${m.smallSize}: ${m.smallMs.toFixed(2)} ms, n=${m.largeSize}: ${m.largeMs.toFixed(2)} ms (${m.ratio.toFixed(1)}x)`;
}

/**
 * Fails (throws) unless `run` grows at most about linearly between
 * `makeInput(n)` and `makeInput(factor × n)`. Each input is built once,
 * outside the timings. Returns the passing measurement.
 */
export function expectLinearGrowth<T>(
  makeInput: (size: number) => T,
  run: (input: T) => unknown,
  options: LinearGrowthOptions,
): LinearGrowthMeasurement {
  const resolved = {
    n: options.n,
    factor: options.factor ?? DEFAULTS.factor,
    maxRatio: options.maxRatio ?? DEFAULTS.maxRatio,
    floorMs: options.floorMs ?? DEFAULTS.floorMs,
    runs: options.runs ?? DEFAULTS.runs,
    now: options.now ?? defaultGrowthClock(),
  };
  const attempts = options.attempts ?? DEFAULTS.attempts;
  if (!Number.isInteger(resolved.n) || resolved.n < 1) {
    throw new RangeError(`expectLinearGrowth: n must be a positive integer, got ${options.n}`);
  }
  if (!(resolved.factor > 1) || !(resolved.maxRatio > 0) || !(resolved.floorMs >= 0)) {
    throw new RangeError('expectLinearGrowth: factor must be > 1, maxRatio > 0 and floorMs >= 0');
  }
  if (!Number.isInteger(resolved.runs) || resolved.runs < 1 || !Number.isInteger(attempts) || attempts < 1) {
    throw new RangeError('expectLinearGrowth: runs and attempts must be positive integers');
  }

  const small = makeInput(resolved.n);
  const large = makeInput(resolved.n * resolved.factor);
  const failed: LinearGrowthMeasurement[] = [];
  for (let i = 0; i < attempts; i++) {
    const measurement = measureGrowth(small, large, run, resolved);
    if (measurement.ratio < resolved.maxRatio) return measurement;
    failed.push(measurement);
  }
  throw new Error(
    `expected at most linear growth (about ${resolved.factor}x for ${resolved.factor}x the input, ` +
      `limit ${resolved.maxRatio}x), but every attempt grew faster:\n  ${failed.map(format).join('\n  ')}`,
  );
}
