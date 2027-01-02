import {
  Algorithm,
  AlgorithmConfig,
  opsToCharge,
  RateLimitRuleResult,
  Store,
  StoreRequest,
} from '@limitkit/core';
import { buildBatch, RedisAlgorithm } from './batch-script';
import {
  NodeRedisCompatibleClient,
  RedisClientLike,
  RedisCompatible,
  RedisScriptResult,
} from './types';

function isNodeRedisClient(
  redis: RedisClientLike,
): redis is NodeRedisCompatibleClient {
  return 'scriptLoad' in redis && 'evalSha' in redis;
}

const invalidResult = () =>
  new Error('Redis script returned an invalid result');

function toRuleResult(
  reply: unknown,
  { limit }: RedisCompatible,
): RateLimitRuleResult {
  if (!Array.isArray(reply) || reply.length !== 4) throw invalidResult();

  const [allowed, remaining, resetAt, availableAt] = reply.map(
    Number,
  ) as RedisScriptResult;
  return {
    allowed: !!allowed,
    limit,
    remaining,
    resetAt,
    availableAt: availableAt === 0 ? undefined : availableAt,
  };
}

/**
 * Keeps rate limit state in Redis, so every app instance shares it.
 *
 * Each algorithm supplies a Lua script that reads its state, decides, and
 * writes the new state. {@link RedisStore.consume} runs all of a request's
 * algorithms in one script, so concurrent requests can't interleave.
 *
 * Keys are used as given: `RateLimiter` already adds the rule and algorithm
 * config to them. On Redis Cluster, the keys of one request must share a hash
 * slot.
 *
 * Scripts are loaded on first use, run with `EVALSHA`, and loaded again if
 * Redis loses its script cache.
 *
 * @example
 * ```typescript
 * import { RedisStore, fixedWindow } from '@limitkit/redis';
 * import { createClient } from 'redis';
 *
 * const redis = createClient();
 * await redis.connect();
 *
 * const store = new RedisStore(redis);
 * const algorithm = fixedWindow({ window: 60, limit: 100 });
 *
 * const [result] = await store.consume({
 *   ops: [{ key: 'user-123', algorithm, cost: 1 }],
 *   gate: 0,
 *   now: Date.now(),
 * });
 * ```
 *
 * @implements {Store}
 */
export class RedisStore implements Store {
  /** Lua source to the SHA that `EVALSHA` runs it by. */
  private scripts = new Map<string, string>();

  /**
   * Creates a new RedisStore instance.
   *
   * @param redis Connected Redis client instance
   */
  constructor(private redis: RedisClientLike) {}

  /**
   * Checks every op, then charges the ones the gate lets through, in one atomic
   * Lua script. If the gate rejects, or any op throws, nothing is charged.
   *
   * @returns One result per op, in the order of `ops`.
   *
   * @throws BadArgumentsException
   * If an algorithm's configuration is invalid, or a `cost` exceeds a built-in
   * algorithm's limit. Redis isn't called in either case.
   */
  async consume({
    ops,
    gate,
    now,
  }: StoreRequest<RedisAlgorithm>): Promise<RateLimitRuleResult[]> {
    if (ops.length === 1) {
      // One script is already atomic and writes only if it passes, so the gate
      // only decides whether passing is enough to be charged.
      const [{ key, algorithm, cost }] = ops;
      const ifPassed = [{ allowed: true } as RateLimitRuleResult];
      const shouldConsume = opsToCharge(gate, ifPassed).length > 0;
      return [await this.runOne(key, algorithm, now, cost, shouldConsume)];
    }

    for (const { algorithm } of ops) algorithm.validate();
    const { script, plan } = buildBatch({ ops, gate, now });
    const reply = await this.runScript(
      script,
      ops.map(({ key }) => key),
      [plan],
    );
    if (!Array.isArray(reply) || reply.length !== ops.length)
      throw invalidResult();
    return reply.map((result, i) => toRuleResult(result, ops[i].algorithm));
  }

  /**
   * Returns the result one op would get from {@link RedisStore.consume} right
   * now: runs the algorithm's script with its `shouldConsume` argument set to
   * `0`, so nothing is written — no state, no TTL refresh, no sliding-window
   * member or eviction, no key creation.
   */
  async peek<TConfig extends AlgorithmConfig>(
    key: string,
    algorithm: Algorithm<TConfig> & RedisCompatible,
    now: number,
    cost: number = 1,
  ): Promise<RateLimitRuleResult> {
    return this.runOne(key, algorithm, now, cost, false);
  }

  /** Runs one algorithm's own script. */
  private async runOne<TConfig extends AlgorithmConfig>(
    key: string,
    algorithm: Algorithm<TConfig> & RedisCompatible,
    now: number,
    cost: number,
    shouldConsume: boolean,
  ): Promise<RateLimitRuleResult> {
    algorithm.validate();
    const args = algorithm.getLuaArgs(now, cost, shouldConsume);
    return toRuleResult(
      await this.runScript(algorithm.luaScript, [key], args),
      algorithm,
    );
  }

  /** Runs any Lua script by its SHA, loading it if Redis doesn't have it. */
  private async runScript(
    script: string,
    keys: string[],
    args: string[],
  ): Promise<unknown> {
    const { redis } = this;
    const load = async () => {
      const sha = isNodeRedisClient(redis)
        ? await redis.scriptLoad(script)
        : String(await redis.call('SCRIPT', 'LOAD', script));
      this.scripts.set(script, sha);
      return sha;
    };
    const evaluate = (sha: string) =>
      isNodeRedisClient(redis)
        ? redis.evalSha(sha, { keys, arguments: args })
        : redis.evalsha(sha, keys.length, ...keys, ...args);

    const sha = this.scripts.get(script) ?? (await load());
    try {
      return await evaluate(sha);
    } catch (err: any) {
      // Redis drops its script cache when it restarts.
      if (!err?.message?.includes('NOSCRIPT')) throw err;
      return evaluate(await load());
    }
  }
}
