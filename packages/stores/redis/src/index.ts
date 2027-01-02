/**
 * Redis-based distributed rate limiting store for LimitKit.
 *
 * This package provides a Redis-backed implementation of the LimitKit Store interface,
 * enabling distributed rate limiting across multiple servers. It uses Lua scripts to
 * ensure atomic operations and supports multiple rate limiting algorithms.
 *
 * @packageDocumentation
 * @example
 * ```typescript
 * import { RedisStore, fixedWindow } from '@limitkit/redis';
 * import { RateLimiter } from '@limitkit/core';
 * import { createClient } from 'redis';
 *
 * const redis = createClient();
 * await redis.connect();
 *
 * const limiter = new RateLimiter({
 *   store: new RedisStore(redis),
 *   rules: [
 *     {
 *       name: 'global',
 *       key: 'global',
 *       policy: fixedWindow({ window: 60, limit: 100 }),
 *     },
 *   ],
 * });
 * ```
 */

export * from './redis-store';
export * from './types';
export * from './algorithms';
export * from './factory';
