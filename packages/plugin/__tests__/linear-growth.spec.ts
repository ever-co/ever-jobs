import { defaultGrowthClock, expectLinearGrowth } from './linear-growth';

/**
 * T-3019 — the growth check behind the Spec 1689 "stays linear" specs, run on
 * a fake clock: each `run` call advances the clock by a cost model's price
 * for the input size, so the outcome does not depend on the machine.
 */
function fakeClock() {
  let ms = 0;
  return {
    now: () => ms,
    advance: (by: number) => {
      ms += by;
    },
  };
}

/** A `run` whose cost is `cost(size, call)` ms on the fake clock; records each call's size. */
function costModel(cost: (size: number, call: number) => number) {
  const clock = fakeClock();
  const sizes: number[] = [];
  const run = (size: number) => {
    sizes.push(size);
    clock.advance(cost(size, sizes.length));
  };
  return { now: clock.now, run, sizes };
}

const identity = (size: number) => size;

describe('expectLinearGrowth (T-3019)', () => {
  it('passes linear cost, and linear cost on a machine 5x slower', () => {
    const fast = costModel((size) => 0.002 * size);
    expect(expectLinearGrowth(identity, fast.run, { n: 2000, now: fast.now })).toEqual({
      smallSize: 2000,
      largeSize: 8000,
      smallMs: 4,
      largeMs: 16,
      ratio: 4,
    });

    const slow = costModel((size) => 5 * 0.002 * size);
    const measured = expectLinearGrowth(identity, slow.run, { n: 2000, now: slow.now });
    expect(measured.smallMs).toBe(20);
    expect(measured.largeMs).toBe(80);
    expect(measured.ratio).toBe(4);
  });

  it('passes n log n cost', () => {
    const model = costModel((size) => 0.0002 * size * Math.log2(size));
    expect(expectLinearGrowth(identity, model.run, { n: 2000, now: model.now }).ratio).toBeLessThan(5);
  });

  it('fails quadratic cost on every attempt, with the timings in the message', () => {
    const model = costModel((size) => 1e-6 * size * size);
    expect(() => expectLinearGrowth(identity, model.run, { n: 2000, now: model.now })).toThrow(
      /every attempt grew faster:\n {2}n=2000: 4\.00 ms, n=8000: 64\.00 ms \(16\.0x\)/,
    );
    // 3 attempts, each a warm-up plus 3 timings per size
    expect(model.sizes).toHaveLength(3 * (1 + 2 * 3));
  });

  it('fails quadratic cost on a machine 5x slower too: the ratio does not depend on speed', () => {
    const model = costModel((size) => 5e-6 * size * size);
    expect(() => expectLinearGrowth(identity, model.run, { n: 2000, now: model.now })).toThrow(
      /n=2000: 20\.00 ms, n=8000: 320\.00 ms \(16\.0x\)/,
    );
  });

  it('fails cost just over the limit and passes cost just under it', () => {
    const over = costModel((size) => (size === 2000 ? 4 : 32));
    expect(() => expectLinearGrowth(identity, over.run, { n: 2000, now: over.now })).toThrow(/8\.0x/);
    const under = costModel((size) => (size === 2000 ? 4 : 31.9));
    expect(expectLinearGrowth(identity, under.run, { n: 2000, now: under.now }).ratio).toBeCloseTo(7.975);
  });

  it('times the warm-up apart: a slow first call does not count', () => {
    const model = costModel((size, call) => (call === 1 ? 1000 : 0.002 * size));
    expect(expectLinearGrowth(identity, model.run, { n: 2000, now: model.now }).ratio).toBe(4);
  });

  it('takes the best of 3 timings: two stalled runs of the large input still pass', () => {
    // calls: 1 warm-up, then small/large pairs; the large input runs on calls 3, 5 and 7
    const model = costModel((size, call) => 0.002 * size + (call === 3 || call === 5 ? 500 : 0));
    const measured = expectLinearGrowth(identity, model.run, { n: 2000, now: model.now });
    expect(measured.largeMs).toBe(16);
    expect(measured.ratio).toBe(4);
  });

  it('repeats a measurement over the limit: a stalled first attempt still passes', () => {
    // the first attempt's three large runs all stall; the second attempt is clean
    const model = costModel((size, call) => 0.002 * size + (call <= 7 && size === 8000 ? 100 : 0));
    const measured = expectLinearGrowth(identity, model.run, { n: 2000, now: model.now });
    expect(measured.ratio).toBe(4);
    expect(model.sizes).toHaveLength(2 * (1 + 2 * 3));
  });

  it('a sub-millisecond t(n) is measured against the floor, so timer noise cannot fail it', () => {
    // 0.01 ms at n, 0.5 ms at 4n: a 50x raw ratio, but both are noise-sized
    const model = costModel((size) => (size === 100 ? 0.01 : 0.5));
    const measured = expectLinearGrowth(identity, model.run, { n: 100, now: model.now });
    expect(measured.ratio).toBeCloseTo(0.5);
    // without the floor it fails
    const noFloor = costModel((size) => (size === 100 ? 0.01 : 0.5));
    expect(() => expectLinearGrowth(identity, noFloor.run, { n: 100, now: noFloor.now, floorMs: 0 })).toThrow(
      /50\.0x/,
    );
  });

  it('builds each input once, outside the timings, and runs both sizes', () => {
    const made: number[] = [];
    const clock = fakeClock();
    const seen: string[] = [];
    const makeInput = (size: number) => {
      made.push(size);
      clock.advance(10_000); // building an input costs nothing in the measurement
      return 'x'.repeat(size);
    };
    const measured = expectLinearGrowth(
      makeInput,
      (text: string) => {
        seen.push(`${text.length}`);
        clock.advance(text.length / 1000);
      },
      { n: 3000, factor: 3, maxRatio: 6, now: clock.now },
    );
    expect(made).toEqual([3000, 9000]);
    expect(seen).toEqual(['3000', '3000', '9000', '3000', '9000', '3000', '9000']);
    expect(measured).toEqual({ smallSize: 3000, largeSize: 9000, smallMs: 3, largeMs: 9, ratio: 3 });
  });

  it('honours runs and attempts', () => {
    const model = costModel((size) => 1e-6 * size * size);
    expect(() => expectLinearGrowth(identity, model.run, { n: 2000, now: model.now, runs: 1, attempts: 1 })).toThrow();
    expect(model.sizes).toEqual([2000, 2000, 8000]);
  });

  it.each([
    [{ n: 0 }],
    [{ n: 1.5 }],
    [{ n: 10, factor: 1 }],
    [{ n: 10, maxRatio: 0 }],
    [{ n: 10, floorMs: -1 }],
    [{ n: 10, runs: 0 }],
    [{ n: 10, attempts: 0 }],
  ])('rejects bad options %j', (options) => {
    expect(() => expectLinearGrowth(identity, () => undefined, { now: () => 0, ...options })).toThrow(RangeError);
  });

  it('passes a real linear scan on the default clock', () => {
    const scan = (text: string) => {
      let spaces = 0;
      for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 32) spaces++;
      return spaces;
    };
    expectLinearGrowth((size) => 'a '.repeat(size), scan, { n: 200_000 });
  });
});

describe('defaultGrowthClock (T-3019)', () => {
  const cpu = { user: 1500, system: 500 };

  it('reads thread CPU time in ms on Linux and macOS', () => {
    expect(defaultGrowthClock('linux', () => cpu)()).toBe(2);
    expect(defaultGrowthClock('darwin', () => cpu)()).toBe(2);
  });

  it('falls back to wall time on Windows (15.6 ms CPU-time steps) and without threadCpuUsage', () => {
    for (const clock of [defaultGrowthClock('win32', () => cpu), defaultGrowthClock('linux', null)]) {
      const before = performance.now();
      const read = clock();
      expect(read).toBeGreaterThanOrEqual(before);
      expect(read).toBeLessThanOrEqual(performance.now());
    }
  });
});
