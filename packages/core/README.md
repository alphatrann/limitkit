# `@limitkit/core`

[![npm version](https://img.shields.io/npm/v/@limitkit/core)](https://www.npmjs.com/package/@limitkit/core)
[![downloads](https://img.shields.io/npm/dw/@limitkit/core)](https://www.npmjs.com/package/@limitkit/core)
[![license](https://img.shields.io/npm/l/@limitkit/core)](https://github.com/alphatrann/limitkit/blob/main/LICENSE)

The core rate limiting engine for LimitKit. It evaluates rules and policies to decide whether a request should be allowed or rejected.

`@limitkit/core` is store-agnostic and works with multiple storage backends. You can use it in any context, not only REST APIs: GraphQL, WebSockets, and job queues all work.

## Integrations

These LimitKit packages plug into the core engine:

| Package                                                                | Purpose                              |
| ---------------------------------------------------------------------- | ------------------------------------ |
| [`@limitkit/memory`](https://www.npmjs.com/package/@limitkit/memory)   | In-memory store for development      |
| [`@limitkit/redis`](https://www.npmjs.com/package/@limitkit/redis)     | Distributed rate limiting with Redis |
| [`@limitkit/express`](https://www.npmjs.com/package/@limitkit/express) | Express.js middleware                |
| [`@limitkit/nest`](https://www.npmjs.com/package/@limitkit/nest)       | NestJS guards & decorators           |
| [`@limitkit/otel`](https://www.npmjs.com/package/@limitkit/otel)       | OpenTelemetry traces & metrics       |

## Installation

```bash
npm install @limitkit/core
```

## Quick start

Create a `limiter` with your rules and store, then call `limiter.consume`. The `allowed` field of the result tells you whether the request is allowed or rejected.

```ts
import { RateLimiter } from '@limitkit/core';
import { InMemoryStore, fixedWindow } from '@limitkit/memory';

const limiter = new RateLimiter({
  store: new InMemoryStore(),

  rules: [
    {
      name: 'global',
      key: 'global',
      policy: fixedWindow({ window: 60, limit: 100 }),
    },
  ],
});

const result = await limiter.consume(ctx);

if (!result.allowed) {
  console.log('Rate limited');
}
```

The `rules` array is evaluated in order. Once a rule fails, the remaining rules are not evaluated.

## Architecture

Each request goes through this pipeline:

```
request
  ↓
rules
  ↓
key resolution
  ↓
policy evaluation
  ↓
store update
  ↓
decision
```

Each rule:

1. resolves a key (who is being limited)
2. selects a policy (how to limit)
3. consumes quota from the store
4. returns allow / reject

## Rule definition

A rule has these main properties:

```ts
{
  name: "user",
  key: (ctx) => "acc:" + ctx.user.id,
  policy: tokenBucket(...),
  cost: 1
}
```

| Field    | Description                                              |
| -------- | -------------------------------------------------------- |
| `name`   | rule identifier (ensure it is unique in a set of layers) |
| `key`    | groups requests (string, function, or async function)    |
| `policy` | rate limiting algorithm (can be resolved dynamically)    |
| `cost`   | weight per request (default `1`)                         |

## Dynamic policies

A policy can be a function that is resolved per request:

```ts
policy: (ctx) => {
  return ctx.user.plan === 'pro' ? proPolicy : freePolicy;
};
```

Use this to enforce:

- SaaS plan limits
- per-endpoint limits
- feature-based quotas

## Examples

### Layered limits

As a rule of thumb, order rules from global scope to user scope. If any rule fails, evaluation stops and the request is rejected.

```ts
rules: [
  { name: 'global', key: 'global', policy: globalPolicy },
  { name: 'ip', key: (ctx) => 'ip:' + ctx.ip, policy: ipPolicy },
  { name: 'user', key: (ctx) => 'acc:' + ctx.user.id, policy: userPolicy },
];
```

### SaaS plans

This rule picks a policy based on the user's subscription plan.

`policy` can also be an async function that queries your database or cache, but that may increase latency.

```ts
{
  key: (ctx) => "acc:" + ctx.user.id,
  policy: (ctx) => {
    return ctx.user.plan === "pro"
      ? proPolicy
      : freePolicy;
  }
}
```

### Expensive operations

Sometimes it's more convenient to weight requests than to limit how many there are.

Say the `/report` endpoint runs expensive computations. In the snippet below, `cost` makes each request to it consume 10x more tokens than other endpoints, so abuse hits the limit sooner.

```ts
{
  key: (ctx) => "acc:" + ctx.user.id,
  cost: (ctx) => ctx.endpoint === "/report" ? 10 : 1,
  policy: tokenBucketPolicy
}
```

## Result

`consume(context)` returns a normalized `RateLimitResult`:

```ts
interface RateLimitResult {
  id: string;
  allowed: boolean;
  failedRule: string | null;
  rules: IdentifiedRateLimitRuleResult[];
}
```

| Field        | Meaning                                                       |
| ------------ | ------------------------------------------------------------- |
| `id`         | request id, also present on every emitted observability event |
| `allowed`    | request permitted or blocked                                  |
| `failedRule` | the name of the rule that failed, `null` if every rule passes |
| `rules`      | an array containing the results of all evaluated rules        |

The result of each evaluated rule is an `IdentifiedRateLimitRuleResult`:

```ts
interface IdentifiedRateLimitRuleResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAt: number;
  availableAt?: number;
}
```

| Field         | Meaning                                                                 |
| ------------- | ----------------------------------------------------------------------- |
| `allowed`     | request permitted or blocked by the rule                                |
| `limit`       | the maximum number of requests allowed by the rule                      |
| `remaining`   | the remaining number of requests allowed by the rule                    |
| `resetAt`     | the Unix timestamp (ms) after which the limit for the rule fully resets |
| `availableAt` | the Unix timestamp (ms) after which the request is allowed by the rule. |

### Peeking without consuming

`limiter.peek(context)` returns the same `RateLimitResult` as `consume`, but
reads the stores without drawing anything down: no state is updated, no TTL is
refreshed, and no sliding-window entry is added. Use it for `X-RateLimit-*`
headers on requests that should not count, pre-flight checks, and dashboards.

```ts
const result = await limiter.peek(ctx);
res.setHeader('X-RateLimit-Remaining', result.rules[0]?.remaining ?? 0);
```

- `allowed` reports whether `consume(ctx)` would succeed right now.
- Every rule is evaluated (no short-circuit on the first rejection), so `rules`
  is complete; `failedRule` is the first rule that would reject.
- Observers receive `peek.start` / `peek.allow` / `peek.reject` / `peek.error`
  (`onPeekStart`, …) instead of `consume.*` / `rule.*`, so consume metrics are
  not skewed.
- `peek` throws if the store does not implement `Store.peek`. The built-in
  memory, Redis, and PostgreSQL stores all do.

## Observability

`consume()` emits lifecycle events to any registered `RateLimitObserver`: a
`consume.start` root, then `rule.start` / `rule.allow` / `rule.reject` /
`rule.error` per rule, then `consume.allow` / `consume.reject` / `consume.error`.
`peek()` emits only `peek.start` then `peek.allow` / `peek.reject` / `peek.error`.
Every event carries the shared request `id` (also on `RateLimitResult.id`) and
terminal events carry `durationMs`.

An observer is a plain object implementing only the handlers it needs. A handler
that throws is isolated: it never aborts `consume()`, the rule loop, or the
other observers. Its error is routed to `onObserverError`.

```ts
const limiter = new RateLimiter({
  store,
  rules,
  observers: [
    {
      onRuleReject: ({ event, result }) =>
        console.warn(`rate limited by ${event.ruleName}`, result),
      onConsumeError: ({ failure }) =>
        console.error(`rule ${failure.ruleName} failed`, failure.error),
    },
  ],
});

// or register later; the return value unsubscribes
const off = limiter.subscribe(myObserver);
```

For OpenTelemetry traces and metrics out of the box, use
[`@limitkit/otel`](https://www.npmjs.com/package/@limitkit/otel).
