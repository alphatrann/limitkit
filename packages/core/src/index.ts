/**
 * LimitKit Core - Rate Limiting Library
 *
 * Provides flexible, high-performance rate limiting with support for multiple algorithms
 * and storage backends.
 *
 * ## Quick Start
 *
 * ```typescript
 * import { RateLimiter } from '@limitkit/core';
 * import { InMemoryStore } from '@limitkit/memory';
 *
 * const limiter = new RateLimiter({
 *   store: new InMemoryStore(),
 *   rules: [
 *     {
 *       name: 'api-limit',
 *       key: (ctx) => ctx.userId,
 *       policy: new InMemoryFixedWindow({ name: 'fixed-window', window: 60, limit: 100 })
 *     }
 *   ]
 * });
 *
 * const result = await limiter.consume({ userId: 'user-123' });
 * ```
 *
 * ## Features
 * - Multiple rate limiting algorithms (Fixed Window, Sliding Window, Token Bucket, etc.)
 * - Flexible storage backends (Memory, Redis, etc.)
 * - Dynamic rule configuration (static or context-based)
 * - Request cost weighting
 * - Lifecycle events for observability
 * - TypeScript support
 *
 * @packageDocumentation
 */

export * from './rate-limiter';
export * from './types';
export * from './exceptions';
export * from './utils';
export * from './algorithms';
export * from './kernel';
