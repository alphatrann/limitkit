import {
  BadArgumentsException,
  FixedWindow,
  FixedWindowState,
  Gate,
  LimitRule,
  opsToCharge,
  processFixedWindow,
  RateLimiter,
  RateLimitRuleResult,
  RuleOrGroup,
  Store,
  StoreOp,
  StoreRequest,
} from '../src';

class TestFixedWindow extends FixedWindow {}

/** Smallest store that follows the documented `Store.consume` recipe. */
class KernelStore implements Store {
  private states = new Map<string, FixedWindowState>();

  async consume({ ops, gate, now }: StoreRequest) {
    const run = ({ key, algorithm, cost }: StoreOp) =>
      processFixedWindow(
        algorithm.config as any,
        this.states.get(key),
        now,
        cost,
      );
    const results = ops.map((op) => run(op).output);
    for (const i of opsToCharge(gate, results))
      this.states.set(ops[i].key, run(ops[i]).state);
    return results;
  }

  /** Charged amount per rule name or bucket. */
  get charged() {
    return Object.fromEntries(
      [...this.states].map(([key, { count }]) => [key.split(':')[1], count]),
    );
  }
}

const rule = (
  name: string,
  limit: number,
  extra: Partial<LimitRule> = {},
): LimitRule => ({
  name,
  key: 'k',
  policy: new TestFixedWindow({ name: 'fixed-window', window: 1e6, limit }),
  ...extra,
});

function setup(rules: RuleOrGroup[]) {
  const store = new KernelStore();
  return { store, limiter: new RateLimiter({ store, rules }) };
}

/** A rule that always rejects, by costing more than is left after one spend. */
async function spent(store: KernelStore, name: string) {
  const full = rule(name, 1);
  await new RateLimiter({ store, rules: [full] }).consume({});
  return full;
}

describe('RateLimiter.consume is atomic across rules', () => {
  it('charges no rule when a later one rejects, however often it is retried', async () => {
    const { store, limiter } = setup([rule('a', 100), rule('b', 2)]);
    for (let i = 0; i < 50; i++) await limiter.consume({});
    expect(store.charged).toEqual({ a: 2, b: 2 });
  });

  it('charges nothing inside a nested group that rejected', async () => {
    const store = new KernelStore();
    const b = await spent(store, 'b');
    const limiter = new RateLimiter({
      store,
      rules: [
        {
          mode: 'any',
          rules: [{ mode: 'all', rules: [rule('a', 5), b] }, rule('c', 5)],
        },
      ],
    });

    expect((await limiter.consume({})).allowed).toBe(true);
    expect(store.charged).toEqual({ b: 1, c: 1 });
  });

  it('charges every passing child of an `any`', async () => {
    const { store, limiter } = setup([
      { mode: 'any', rules: [rule('a', 5), rule('b', 5)] },
    ]);
    await limiter.consume({});
    expect(store.charged).toEqual({ a: 1, b: 1 });
  });

  it('a zero-cost rule on a spent counter neither rejects nor charges', async () => {
    const store = new KernelStore();
    const full = await spent(store, 'full');
    const limiter = new RateLimiter({
      store,
      rules: [{ ...full, cost: 0 }, rule('a', 5)],
    });

    const result = await limiter.consume({});
    expect(result.allowed).toBe(true);
    expect(result.rules[0]).toMatchObject({ name: 'full', remaining: 0 });
    expect(store.charged).toEqual({ full: 1, a: 1 });
  });

  it('resolves every rule before the store is called, so a throwing resolver charges nothing', async () => {
    const { store, limiter } = setup([
      rule('a', 5),
      rule('b', 5, {
        cost: () => {
          throw new Error('boom');
        },
      }),
    ]);
    await expect(limiter.consume({})).rejects.toThrow('boom');
    expect(store.charged).toEqual({});
  });
});

describe('rules sharing a stored key', () => {
  const shared = (name: string, limit: number, cost = 1) =>
    rule(name, limit, { bucket: 'shared', cost });

  it('are charged once for the sum of their costs', async () => {
    const { store, limiter } = setup([shared('a', 10, 3), shared('b', 10, 4)]);

    const first = await limiter.consume({});
    expect(first.rules.map((r) => [r.name, r.remaining])).toEqual([
      ['a', 3],
      ['b', 3],
    ]);
    expect(store.charged).toEqual({ shared: 7 });

    // 3 left: each rule would fit alone, but not both.
    expect((await limiter.consume({})).allowed).toBe(false);
    expect(store.charged).toEqual({ shared: 7 });
  });

  it('throw when the sum can never fit', async () => {
    const { limiter } = setup([shared('a', 5, 3), shared('b', 5, 3)]);
    await expect(limiter.consume({})).rejects.toThrow(BadArgumentsException);
  });

  it('throw when an `any` group separates them', async () => {
    const acrossBranches = setup([
      { mode: 'any', rules: [shared('a', 5), shared('b', 5)] },
    ]);
    const outsideAndInside = setup([
      shared('a', 5),
      { mode: 'any', rules: [shared('b', 5), rule('c', 5)] },
    ]);
    for (const { store, limiter } of [acrossBranches, outsideAndInside]) {
      await expect(limiter.consume({})).rejects.toThrow(
        /"b" shares a bucket .* another branch of an "any"/,
      );
      await expect(limiter.consume({})).rejects.toThrow(BadArgumentsException);
      expect(store.charged).toEqual({});
    }
  });

  it('may sit in the same `any` branch, or be a zero-cost probe in another', async () => {
    const { store, limiter } = setup([
      shared('probe', 5, 0),
      {
        mode: 'any',
        rules: [
          { mode: 'all', rules: [shared('a', 5), shared('b', 5)] },
          rule('c', 5),
        ],
      },
    ]);
    expect((await limiter.consume({})).allowed).toBe(true);
    expect(store.charged).toEqual({ shared: 2, c: 1 });
  });
});

describe('opsToCharge', () => {
  // ops 0 and 2 pass; op 1 rejects.
  const results = [true, false, true].map((allowed) => ({
    allowed,
  })) as RateLimitRuleResult[];
  const all = (...rules: Gate[]): Gate => ({ mode: 'all', rules });
  const any = (...rules: Gate[]): Gate => ({ mode: 'any', rules });

  it.each<[string, Gate, number[]]>([
    ['single pass', 0, [0]],
    ['single reject', 1, []],
    ['all passing', all(0, 2), [0, 2]],
    ['all with a reject', all(0, 1, 2), []],
    ['any skips the reject', any(0, 1, 2), [0, 2]],
    ['any rejecting', any(1), []],
    ['any(all(reject), pass)', any(all(0, 1), 2), [2]],
    ['all(any(reject, pass), pass)', all(any(1, 2), 0), [2, 0]],
    ['all(pass, any(reject)) rejects the request', all(0, any(1)), []],
    ['empty all passes and charges nothing', all(all(), 0), [0]],
    ['an op mentioned twice is charged once', all(0, all(0, 2)), [0, 2]],
  ])('%s', (_name, gate, expected) => {
    expect(opsToCharge(gate, results)).toEqual(expected);
  });
});
