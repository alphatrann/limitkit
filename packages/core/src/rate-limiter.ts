import { randomUUID } from 'crypto';
import {
  BadArgumentsException,
  EmptyRulesException,
  UndefinedKeyException,
} from './exceptions';
import {
  Algorithm,
  AlgorithmConfig,
  ConsumeEvent,
  Gate,
  IdentifiedRateLimitRuleResult,
  Limiter,
  LimitEventMap,
  LimitEventName,
  LimitRule,
  RateLimitConfig,
  RateLimitObserver,
  RateLimitResult,
  RateLimitRuleResult,
  RuleEvent,
  RuleGroup,
  RuleOrGroup,
  Store,
  StoreOp,
  isRuleGroup,
} from './types';
import { addConfigToKey } from './utils';

type NodeOutcome =
  | { status: 'skipped' }
  | { status: 'allowed' }
  | { status: 'rejected'; failedRule: string };

/** A rule whose resolvers have run. */
interface ResolvedRule {
  event: RuleEvent;
  /** Index into {@link Run.ops}, or unset when `when` skipped the rule. */
  op?: number;
}

/** A group whose children have been resolved. Empty when `when` skipped it. */
interface ResolvedGroup {
  mode: RuleGroup['mode'];
  name?: string;
  children: ResolvedNode[];
}

type ResolvedNode = ResolvedRule | ResolvedGroup;

/** State of one `consume()` or `peek()` call. */
interface Run<C> {
  ctx: C;
  consumeEvent: ConsumeEvent;
  /** `false` for {@link RateLimiter.peek}: write nothing, emit no `rule.*`. */
  shouldConsume: boolean;
  /** One op per distinct stored key. */
  ops: StoreOp[];
  /** Per op, the `any` branch its charging rules sit in. */
  branches: (symbol | undefined)[];
  /** Every rule that has an op, in order. */
  rules: ResolvedRule[];
}

const ROOT_EVENTS = {
  consume: {
    start: 'consume.start',
    allow: 'consume.allow',
    reject: 'consume.reject',
    error: 'consume.error',
  },
  peek: {
    start: 'peek.start',
    allow: 'peek.allow',
    reject: 'peek.reject',
    error: 'peek.error',
  },
} as const;

/**
 * Maps each lifecycle event to the {@link RateLimitObserver} method that receives it.
 */
const OBSERVER_METHOD: Record<LimitEventName, keyof RateLimitObserver> = {
  'consume.start': 'onConsumeStart',
  'consume.allow': 'onConsumeAllow',
  'consume.reject': 'onConsumeReject',
  'consume.error': 'onConsumeError',
  'peek.start': 'onPeekStart',
  'peek.allow': 'onPeekAllow',
  'peek.reject': 'onPeekReject',
  'peek.error': 'onPeekError',
  'rule.start': 'onRuleStart',
  'rule.allow': 'onRuleAllow',
  'rule.skip': 'onRuleSkip',
  'rule.reject': 'onRuleReject',
  'rule.error': 'onRuleError',
};

/** Resolve a value that may be static, or a sync or async function of `ctx`. */
async function resolve<C, T>(
  value: T | ((ctx: C) => T | Promise<T>),
  ctx: C,
): Promise<T> {
  return typeof value === 'function'
    ? (value as (ctx: C) => T | Promise<T>)(ctx)
    : value;
}

/**
 * Build the gate the store evaluates, or `undefined` when everything under
 * `node` was skipped. A zero-cost rule can't reject, so it becomes an empty
 * `all`, which always passes and charges nothing.
 */
function toGate(node: ResolvedNode): Gate | undefined {
  if ('children' in node) {
    const rules = node.children.map(toGate).filter((g) => g !== undefined);
    return rules.length > 0 ? { mode: node.mode, rules } : undefined;
  }
  return node.op !== undefined && node.event.cost === 0
    ? { mode: 'all', rules: [] }
    : node.op;
}

/**
 * Core rate limiter implementation that enforces rate limiting rules.
 *
 * The request is allowed if every rule passes. If one rejects, no rule is
 * charged. Entries may also be {@link RuleGroup}s (`all` / `any`) that nest; the
 * top level is an implicit `all`.
 *
 * Use cases:
 * - API rate limiting (requests per second/minute)
 * - Preventing brute force attacks
 * - Protecting backend resources from traffic spikes
 * - Multi-tier rate limiting (e.g., per-user AND per-IP limits simultaneously)
 *
 * @template C The context type that contains information about each request.
 *             Passed to rule resolvers to dynamically determine keys, costs, and policies.
 *
 * @example
 * ```typescript
 * const limiter = new RateLimiter({
 *   store: redisStore,
 *   rules: [
 *     {
 *       name: 'per-user-limit',
 *       key: (ctx) => ctx.userId,
 *       policy: fixedWindow({ window: 60, limit: 100 })
 *     }
 *   ]
 * });
 *
 * const result = await limiter.consume({ userId: 'user-123' });
 * if (!result.allowed) {
 *   return 429
 * }
 * ```
 * @see Limiter
 * @see LimitRule
 * @see Store
 */
export class RateLimiter<C = unknown> implements Limiter<C> {
  private rules: RuleOrGroup<C>[] = [];
  private store: Store;
  private observers: RateLimitObserver[] = [];

  /**
   * Create a new rate limiter instance.
   * @throws {EmptyRulesException} If the list of rules is empty
   * @throws {Error} If the store was built for `@limitkit/core` 1.x
   * @param config - Configuration for the rate limiter
   * @see RateLimitConfig
   */
  constructor({ rules, store, observers }: RateLimitConfig<C>) {
    if (rules.length === 0) throw new EmptyRulesException();
    // 1.x stores took `(key, algorithm, now, cost)`.
    if (store.consume.length > 1)
      throw new Error(
        'This store was built for @limitkit/core 1.x. Upgrade the store package, or change a custom store to consume({ ops, gate, now }).',
      );
    this.rules = rules ?? this.rules;
    this.store = store;
    this.observers = observers ? [...observers] : [];
  }

  /**
   * Create a new limiter with `newRules` appended to this limiter's rules
   * (i.e. to the top-level `all` group). This limiter is not modified.
   *
   * The new limiter shares the same `store` and observer objects. Observers
   * subscribed to this limiter later via {@link RateLimiter.subscribe} are not
   * carried over; subscribe on the extended limiter separately.
   *
   * `C2` may narrow the context (`C2 extends C`): extending a base limiter with
   * rules that need a richer context yields a limiter whose `consume` requires
   * that richer context.
   *
   * @param newRules - rules or groups to append after the existing rules
   * @returns a new {@link RateLimiter}
   *
   * @example
   * ```typescript
   * const authedLimiter = publicLimiter.extend(authenticatedRules);
   * ```
   */
  extend<C2 extends C = C>(newRules: RuleOrGroup<C2>[]): RateLimiter<C2> {
    return new RateLimiter<C2>({
      rules: [...this.rules, ...newRules],
      store: this.store,
      observers: this.observers,
    });
  }

  /**
   * Return the configuration object
   * @returns {RateLimitConfig<C>}
   */
  get config(): RateLimitConfig<C> {
    return {
      rules: this.rules,
      store: this.store,
      observers: this.observers,
    };
  }

  /**
   * Register a telemetry collector for `consume()` lifecycle events.
   *
   * @param observer - the collector to notify
   * @returns a function that removes the observer when called
   */
  subscribe(observer: RateLimitObserver): () => void {
    this.observers.push(observer);
    return () => {
      this.observers = this.observers.filter((o) => o !== observer);
    };
  }

  /**
   * Notify every registered observer of a lifecycle event.
   *
   * Dispatch is synchronous and fire-and-forget: a handler that throws is
   * isolated (its error is routed to `onObserverError`) and never aborts the
   * loop, the other observers, or `consume()`.
   */
  private emit<K extends LimitEventName>(
    name: K,
    payload: LimitEventMap[K],
  ): void {
    const method = OBSERVER_METHOD[name];
    for (const observer of this.observers) {
      const handler = observer[method] as
        ((p: LimitEventMap[K]) => void) | undefined;
      if (!handler) continue;
      try {
        handler.call(observer, payload);
      } catch (error) {
        try {
          observer.onObserverError?.(error, name);
        } catch {
          // An onObserverError that itself throws is swallowed — telemetry
          // must never break consume().
        }
      }
    }
  }

  /**
   * Check if a request should be allowed under the configured rate limits.
   *
   * Resolves every rule, then checks and charges them in one atomic store call.
   * If the request is rejected, no rule is charged.
   *
   * A {@link RuleGroup} with `mode: 'any'` allows if any child allows, and
   * charges every child that does. It rejects only when all evaluated children
   * reject, reporting the group's `name` (else the first rejected child) as
   * `failedRule`. `all` groups behave like the top level. Nothing inside a
   * nested group that rejected is charged.
   *
   * Rules that resolve to the same stored key (a shared {@link LimitRule.bucket})
   * are charged together for the sum of their costs.
   *
   * A rule whose {@link LimitRule.when} predicate resolves falsy is skipped
   * before any other resolver runs: no key, policy, or cost is resolved, the
   * store is not touched, the rule emits `rule.skip` instead of
   * `rule.allow` / `rule.reject`, and it does **not** appear in
   * {@link RateLimitResult.rules}. A request that skips every rule is allowed.
   *
   * Each rule resolution (`when`, key, cost, policy) can be static or dynamic:
   * - Static: evaluated once and reused
   * - Dynamic: evaluated per request based on context
   * - Async: evaluated asynchronously (e.g., database lookups)
   *
   * A resolved `cost` of `0` makes the rule an inert probe — it is evaluated
   * and reported in `result.rules`, but never rejects and never advances
   * stored state. A negative cost throws {@link BadArgumentsException}.
   *
   * @param ctx - Request context passed to rule resolvers to determine dynamic values.
   *
   * @example
   * ```typescript
   * const result = await limiter.consume({
   *   userId: 'user-123',
   *   ip: '192.168.1.1',
   *   endpoint: '/api/search'
   * });
   *
   * if (!result.allowed) {
   *   console.log(`Rate limited. Retry at ${new Date(result.availableAt)}`);
   * }
   * ```
   *
   * @returns {RateLimitResult} an object containing:
   * - `id` (string): request id, also present on every emitted lifecycle event
   * - `allowed` (boolean): whether the request is allowed
   * - `failedRule` (string): the name of the failed rule, `null` if every rule passes
   * - `rules` ({@link IdentifiedRateLimitRuleResult}): one entry per rule, in
   *   order, up to the one that rejected; skipped rules are omitted. When the
   *   request is rejected, a rule that passed reports the `remaining` it would
   *   have had if charged, as {@link RateLimiter.peek} does.
   *
   * @throws UndefinedKeyException if a rule's resolved key is empty or undefined
   * @throws BadArgumentsException if a rule's resolved cost is negative, if the
   *   summed cost of rules sharing a stored key exceeds the limit, or if rules
   *   share a stored key across branches of an `any` group
   * @throws Any error thrown by a rule's `when` / `key` / `cost` / `policy`
   *   resolver or by the store — it propagates unchanged after `rule.error`
   *   and `consume.error` are emitted. Keep resolvers total; use `when` to
   *   guard a rule rather than letting a resolver throw.
   *
   * @see RateLimitResult
   */
  async consume(ctx: C): Promise<RateLimitResult> {
    return this.run(ctx, true);
  }

  /**
   * Report what {@link RateLimiter.consume} would return for `ctx` right now,
   * without consuming anything.
   *
   * Keys, policies and costs resolve exactly as in `consume`, but the store is
   * read only: no state is written, no TTL is refreshed and no sliding-window
   * entry is added. Unlike `consume`, `rules` doesn't stop at the first
   * rejection, so it is complete, e.g. for `X-RateLimit-*` headers;
   * `failedRule` is the first rule that would reject.
   * `allowed` is `true` when a `consume(ctx)` would succeed.
   *
   * Observers receive `peek.start` / `peek.allow` / `peek.reject` /
   * `peek.error` (not `consume.*` or `rule.*`), so consume metrics are not skewed.
   *
   * @param ctx - Request context passed to rule resolvers.
   * @throws Error if the store does not declare `supportsPeek`
   * @throws UndefinedKeyException if a rule's resolved key is empty or undefined
   * @throws BadArgumentsException if a rule's resolved cost is negative
   */
  async peek(ctx: C): Promise<RateLimitResult> {
    if (typeof this.store.peek !== 'function')
      throw new Error('peek() is not supported by this store');
    return this.run(ctx, false);
  }

  private async run(ctx: C, shouldConsume: boolean): Promise<RateLimitResult> {
    const names = ROOT_EVENTS[shouldConsume ? 'consume' : 'peek'];
    const consumeEvent: ConsumeEvent = {
      id: randomUUID(),
      timestamp: Date.now(),
      ruleCount: this.rules.length,
    };
    this.emit(names.start, { event: consumeEvent });

    const run: Run<C> = {
      ctx,
      consumeEvent,
      shouldConsume,
      ops: [],
      branches: [],
      rules: [],
    };
    const root = await this.resolveGroup(
      { mode: 'all', rules: this.rules },
      run,
      Symbol(),
    );
    const results = await this.callStore(root, run);

    const evaluated: IdentifiedRateLimitRuleResult[] = [];
    const outcome = this.settle(root, run, results, evaluated);
    const rejected = outcome.status === 'rejected';
    const result: RateLimitResult = {
      id: consumeEvent.id,
      allowed: !rejected,
      failedRule: rejected ? outcome.failedRule : null,
      rules: evaluated,
    };
    this.emit(rejected ? names.reject : names.allow, {
      event: consumeEvent,
      result,
      durationMs: Date.now() - consumeEvent.timestamp,
    });
    return result;
  }

  /**
   * Resolve a group's children. `branch` identifies the closest enclosing `any`
   * child: rules in the same branch pass or fail together.
   */
  private async resolveGroup(
    group: RuleGroup<C>,
    run: Run<C>,
    branch: symbol,
  ): Promise<ResolvedGroup> {
    const children: ResolvedNode[] = [];
    if (await resolve(group.when ?? true, run.ctx)) {
      for (const child of group.rules) {
        const childBranch = group.mode === 'any' ? Symbol() : branch;
        children.push(
          isRuleGroup(child)
            ? await this.resolveGroup(child, run, childBranch)
            : await this.resolveRule(child, run, childBranch),
        );
      }
    }
    return { mode: group.mode, name: group.name, children };
  }

  /**
   * Run a rule's resolvers and add its op to the store call.
   */
  private async resolveRule(
    rule: LimitRule<C>,
    run: Run<C>,
    branch: symbol,
  ): Promise<ResolvedRule> {
    const event: RuleEvent = {
      id: run.consumeEvent.id,
      ruleName: rule.name,
      timestamp: Date.now(),
    };
    const resolved: ResolvedRule = { event };

    try {
      if (!(await resolve(rule.when ?? true, run.ctx))) return resolved;

      const algorithm = await resolve(rule.policy, run.ctx);
      event.policy = algorithm.config;

      event.key = await resolve(rule.key, run.ctx);
      if (!event.key) throw new UndefinedKeyException(rule.name);

      const cost = (await resolve(rule.cost, run.ctx)) ?? 1;
      if (cost < 0)
        throw new BadArgumentsException(
          `Cost must be a non-negative integer, got cost=${cost}`,
        );
      event.cost = cost;

      const key = addConfigToKey(
        algorithm.config,
        event.key,
        rule.bucket ?? rule.name,
      );
      resolved.op = this.addOp(run, { key, algorithm, cost }, branch, rule);
    } catch (error) {
      this.fail(run, [resolved], error);
    }

    run.rules.push(resolved);
    return resolved;
  }

  /**
   * Add an op to the store call, or its cost to the op that already has its key.
   *
   * @returns the op's index
   */
  private addOp(
    run: Run<C>,
    op: StoreOp,
    branch: symbol,
    rule: LimitRule<C>,
  ): number {
    let index = run.ops.findIndex(({ key }) => key === op.key);
    if (index === -1) index = run.ops.push({ ...op, cost: 0 }) - 1;
    if (op.cost === 0) return index;

    // Branches of an `any` pass or fail on their own, so no single cost is
    // right for a counter that two of them share.
    if ((run.branches[index] ?? branch) !== branch)
      throw new BadArgumentsException(
        `Rule "${rule.name}" shares a bucket with a rule in another branch of an "any" group. Move the shared rule outside the "any", for example all(shared, any(a, b)).`,
      );
    run.branches[index] = branch;
    run.ops[index].cost += op.cost;
    return index;
  }

  /**
   * Get one result per op, charging them only when `run.shouldConsume`.
   */
  private async callStore(
    root: ResolvedGroup,
    run: Run<C>,
  ): Promise<RateLimitRuleResult[]> {
    const { ops } = run;
    if (ops.length === 0) return [];
    const now = Date.now();
    try {
      if (run.shouldConsume)
        return await this.store.consume({
          ops,
          gate: toGate(root) as Gate,
          now,
        });

      const results: RateLimitRuleResult[] = [];
      for (const { key, algorithm, cost } of ops)
        results.push(
          await (this.store as Required<Store>).peek(key, algorithm, now, cost),
        );
      return results;
    } catch (error) {
      // One call covers every rule, so the failure belongs to all of them.
      return this.fail(run, run.rules, error);
    }
  }

  /**
   * Report a failure on `rules`, then rethrow the original error.
   */
  private fail(run: Run<C>, rules: ResolvedRule[], error: unknown): never {
    const failures = rules.map(({ event }) => ({
      ruleName: event.ruleName,
      error: error as Error,
    }));
    rules.forEach(({ event }, i) => {
      this.emitRuleStart(run, event);
      this.emitRule(run, 'rule.error', {
        event,
        failure: failures[i],
        durationMs: Date.now() - event.timestamp,
      });
    });
    this.emit(ROOT_EVENTS[run.shouldConsume ? 'consume' : 'peek'].error, {
      event: run.consumeEvent,
      failure: failures[0],
      durationMs: Date.now() - run.consumeEvent.timestamp,
    });
    throw error;
  }

  /** Emit a `rule.*` event, unless this is a `peek`. */
  private emitRule<K extends LimitEventName>(
    run: Run<C>,
    name: K,
    payload: LimitEventMap[K],
  ): void {
    if (run.shouldConsume) this.emit(name, payload);
  }

  private emitRuleStart(
    run: Run<C>,
    { id, ruleName, timestamp }: RuleEvent,
  ): void {
    this.emitRule(run, 'rule.start', { event: { id, ruleName, timestamp } });
  }

  /**
   * Combine the store's results into an outcome, emitting each rule's events and
   * collecting its result in order. A group whose `when` is falsy, or whose
   * children were all skipped, is `skipped` (neutral to its parent).
   */
  private settle(
    node: ResolvedNode,
    run: Run<C>,
    results: RateLimitRuleResult[],
    evaluated: IdentifiedRateLimitRuleResult[],
  ): NodeOutcome {
    if (!('children' in node))
      return this.settleRule(node, run, results, evaluated);

    let anyEvaluated = false;
    let anyAllowed = false;
    let firstRejected: string | undefined;
    for (const child of node.children) {
      const outcome = this.settle(child, run, results, evaluated);
      if (outcome.status === 'skipped') continue;
      anyEvaluated = true;
      if (outcome.status === 'allowed') {
        anyAllowed = true;
      } else {
        // `consume` reports up to the first rejection; `peek` keeps going so the
        // report covers every rule.
        if (node.mode === 'all' && run.shouldConsume) return outcome;
        firstRejected ??= outcome.failedRule;
      }
    }
    if (!anyEvaluated) return { status: 'skipped' };
    if (node.mode === 'all' && firstRejected !== undefined)
      return { status: 'rejected', failedRule: firstRejected };
    if (node.mode === 'any' && !anyAllowed)
      return {
        status: 'rejected',
        failedRule: node.name ?? (firstRejected as string),
      };
    return { status: 'allowed' };
  }

  private settleRule(
    { event, op }: ResolvedRule,
    run: Run<C>,
    results: RateLimitRuleResult[],
    evaluated: IdentifiedRateLimitRuleResult[],
  ): NodeOutcome {
    this.emitRuleStart(run, event);
    const durationMs = Date.now() - event.timestamp;
    if (op === undefined) {
      this.emitRule(run, 'rule.skip', { event, durationMs });
      return { status: 'skipped' };
    }

    // A zero-cost rule is an inert probe: it reports its standing for headers
    // and telemetry, but never rejects.
    const result =
      event.cost === 0
        ? { ...results[op], allowed: true, availableAt: undefined }
        : results[op];
    evaluated.push({ ...result, name: event.ruleName });
    this.emitRule(run, result.allowed ? 'rule.allow' : 'rule.reject', {
      event,
      result,
      durationMs,
    });
    return result.allowed
      ? { status: 'allowed' }
      : { status: 'rejected', failedRule: event.ruleName };
  }
}
