# LimitKit

**Declarative rate limiting for Node.js.**

Define your rules in one place, pass in a context object, and get back a decision.

## Table of Contents

- [Why LimitKit?](#why-limitkit)
- [Installation](#installation)
- [Quick example](#quick-example)
- [How it works](#how-it-works)
- [Core concepts](#core-concepts)
- [Policies](#policies)
- [Real-world example](#real-world-example)
- [Packages](#packages)
- [Common recipes](#common-recipes)
- [AI / LLM rate limiting](#ai--llm-rate-limiting)
- [Extending LimitKit](#extending-limitkit)
- [Comparisons](#comparisons)
- [Contributing](#contributing)
- [License](#license)

## Why LimitKit?

Rate limiting code gets messy as your app grows:

```ts
app.use(async (req, res, next) => {
  try {
    await globalLimiter.consume('global');
    await ipLimiter.consume('ip:' + req.ip);

    if (req.user) {
      if (req.user.plan === 'pro') {
        await proLimiter.consume('acc:' + req.user.id);
      } else {
        await freeLimiter.consume('acc:' + req.user.id);
      }

      if (req.path.includes('export')) {
        if (req.user.plan === 'pro') {
          await exportLimiter.consume('acc:' + req.user.id, 1);
        } else {
          await exportLimiter.consume('acc:' + req.user.id, 10);
        }
      }
    }
  } catch {
    return res.status(429).json({ message: 'Too many requests' });
  }
  next();
});
```

Every new rule adds another limiter instance, another conditional, and another place to keep in sync.

LimitKit replaces this with a schema of rules and a single `consume` call:

```ts
const limiter = new RateLimiter({
  store,
  rules: [
    {
      name: 'global',
      key: 'global',
      policy: fixedWindow({ window: 1, limit: 1000 }),
    },
    {
      name: 'ip',
      key: (req) => 'ip:' + req.ip,
      policy: fixedWindow({ window: 1, limit: 500 }),
    },
    {
      name: 'user-plan',
      key: (req) => 'acc:' + req.user.id,
      policy: (req) =>
        req.user.plan === 'pro'
          ? slidingWindow({ window: 60, limit: 1000 })
          : slidingWindow({ window: 60, limit: 100 }),
    },
    {
      name: 'costly',
      key: (req) => 'acc:' + req.user.id,
      cost: (req) =>
        req.path.includes('export') ? (req.user.plan === 'pro' ? 1 : 10) : 1,
      policy: tokenBucket({ capacity: 100, refillRate: 5 }),
    },
  ],
});
```

```ts
app.use(async (req, res, next) => {
  const result = await limiter.consume(req);
  if (!result.allowed)
    return res.status(429).json({ message: 'Too many requests' });
  next();
});
```

The rules sit in one array with no nested conditionals, and adding one doesn't touch the others.

## Installation

```bash
npm install @limitkit/core @limitkit/memory
```

See [Packages](#packages) for all available packages.

## Quick example

```ts
import { RateLimiter } from '@limitkit/core';
import { slidingWindow, InMemoryStore } from '@limitkit/memory';

const limiter = new RateLimiter({
  store: new InMemoryStore(),
  rules: [
    {
      name: 'global',
      key: 'global',
      policy: slidingWindow({ window: 10, limit: 1000 }),
    },
    {
      name: 'per-ip',
      key: (ctx) => 'ip:' + ctx.ip,
      cost: (ctx) => (ctx.isPriority ? 5 : 1),
      policy: slidingWindow({ window: 60, limit: 60 }),
    },
  ],
});

const result = await limiter.consume({ ip: '127.0.0.1', isPriority: false });

if (!result.allowed) {
  console.log(
    `Blocked by "${result.failedRule}". Retry after ${result.rules[0].availableAt}`,
  );
}
```

> Each rule keeps its own counter, scoped by its `name`, so two rules can share a raw key without clashing. Give rules the same `bucket` to make them draw down one shared quota.

## How it works

<p align="center">
  <img src="./assets/pipeline.svg" width="820"
    alt="A single consume() call: a context object flows into the RateLimiter, which resolves a key, a policy, and a cost for each rule, checks them all in one store call, and returns a result. Every step also emits a lifecycle event to any observers." />
</p>

You hand `consume()` a context object. For each rule, the limiter first checks whether it applies (`when`), then works out _who_ to limit (the key), _how_ to limit them (the policy), and _how much_ this request costs. A rule whose `when` is falsy is skipped, and nothing else about it is resolved. Then one atomic store call checks every rule and charges them together. **If any rule rejects, no rule is charged**, so a blocked client can't burn through its other limits by retrying. What comes back tells you whether the request is allowed, which rule stopped it, and where each rule up to that one stands.

A `when`, a key, a policy, or a cost can each be a plain value or a function, sync or async. So a rule can look up a user's plan and choose its limit from that. These functions run for every request, including ones that end up blocked. To keep a cheap check in front of an expensive lookup, put the cheap rule in its own limiter and call that first.

## Core concepts

A rule has two required fields and three optional ones:

```ts
{ name, key, policy, cost?, bucket?, when? }
```

| Field    | Type                              | Description                                                                                                                               |
| -------- | --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `name`   | `string`                          | Unique identifier. Appears in `result.failedRule` when this rule is exceeded, and is the rule's storage scope unless `bucket` is set.     |
| `key`    | `string \| (ctx) => string`       | Who to limit: an IP, a user ID, a global constant, anything. Can be async.                                                                |
| `policy` | `Algorithm \| (ctx) => Algorithm` | Which algorithm to apply. Can be dynamic (e.g., different limits per plan).                                                               |
| `cost`   | `number \| (ctx) => number`       | Weight per request (default: `1`). `0` is an inert probe: evaluated and reported, but it never rejects or advances state.                 |
| `bucket` | `string`                          | Storage scope. Rules sharing a `bucket` draw down one quota for the sum of their costs; defaults to `name`, which keeps each independent. |
| `when`   | `boolean \| (ctx) => boolean`     | Whether the rule applies (default: `true`). Falsy skips it entirely: no key/policy/cost, no store call, absent from `result.rules`.       |

## Policies

Algorithms are imported from the store package (`@limitkit/memory`, `@limitkit/redis`, or `@limitkit/postgres`), not from `@limitkit/core`. The algorithm and the store must come from the same package.

| Algorithm              | Signature                                    | Best for                                                              |
| ---------------------- | -------------------------------------------- | --------------------------------------------------------------------- |
| Fixed Window           | `fixedWindow({ window, limit })`             | Simplest option. Fast, O(1) state. Allows boundary bursts.            |
| Sliding Window         | `slidingWindow({ window, limit })`           | Accurate per-request tracking. No boundary bursts.                    |
| Sliding Window Counter | `slidingWindowCounter({ window, limit })`    | Approximation of sliding window with lower memory overhead.           |
| Token Bucket           | `tokenBucket({ capacity, refillRate })`      | Smooth limiting that tolerates short bursts.                          |
| Leaky Bucket           | `leakyBucket({ capacity, leakRate })`        | Drops requests above the leak rate. Inverse of token bucket.          |
| Leaky Bucket (shaping) | `shapingLeakyBucket({ capacity, leakRate })` | Delays until its queue is full. Returns `availableAt` for scheduling. |
| GCRA                   | `gcra({ burst, interval })`                  | Precise, low-memory rate limiting derived from telecom standards.     |

### Traffic shaping

`shapingLeakyBucket` delays requests instead of dropping them: `availableAt` tells you _when_ each one can safely run. It rejects only when its queue is full, so check `allowed` before you schedule a job:

```ts
const result = await limiter.consume(ctx);
if (!result.allowed) throw new Error('Queue is full');
setTimeout(() => handleJob(), result.rules[0].availableAt - Date.now());
```

## Real-world example

Public and authenticated routes have different contexts: `req.user` is undefined on public routes. A `when` predicate keeps the authenticated rules dormant on public requests, so one limiter and one rule set cover both:

```ts
const limiter = new RateLimiter({
  store,
  rules: [
    {
      name: 'global',
      key: 'global',
      policy: fixedWindow({ window: 1, limit: 1000 }),
    },
    {
      name: 'ip',
      key: (req) => 'ip:' + req.ip,
      policy: fixedWindow({ window: 5, limit: 500 }),
    },

    // Authenticated-only. `when` is checked before anything else, so
    // `req.user` is dereferenced only once it exists.
    {
      name: 'user',
      when: (req) => req.user !== undefined,
      key: (req) => 'acc:' + req.user.id,
      policy: slidingWindow({ window: 60, limit: 100 }),
    },
    {
      name: 'costly',
      when: (req) => req.user !== undefined,
      key: (req) => 'acc:' + req.user.id,
      cost: (req) => (req.path.includes('export') ? 10 : 1),
      policy: tokenBucket({ refillRate: 5, capacity: 100 }),
    },
    {
      name: 'plan',
      when: (req) => req.user !== undefined,
      key: (req) => 'acc:' + req.user.id,
      policy: (req) =>
        req.user.plan === 'pro'
          ? gcra({ burst: 1000, interval: 30 })
          : gcra({ burst: 100, interval: 60 }),
    },
  ],
});
```

On a public request the last three rules resolve nothing, touch no store, and never appear in `result.rules`, so you don't need a second limiter or a branch at the call site. (Rule arrays still compose with `[...a, ...b]` when you'd rather keep sets in separate modules.)

## Packages

<p align="center">
  <img src="./assets/architecture.svg" width="820"
    alt="@limitkit/core sits at the centre. Entry points (Express, Nest, or a direct consume() call) feed it. Stores hold quota state, algorithms compute the limiting, observers receive lifecycle events, and @limitkit/ai turns token budgets into a policy — each one a separate, optional package plugging into an interface core defines." />
</p>

`@limitkit/core` is the engine. Everything else is optional. The store, algorithms, framework adapter, and observers each connect through an interface core defines, and you can replace any one of them without touching the rest.

| Package                                                             | Role                                   | Status                |
| ------------------------------------------------------------------- | -------------------------------------- | --------------------- |
| [`@limitkit/core`](./packages/core/README.md)                       | Orchestration engine                   | Required              |
| [`@limitkit/redis`](./packages/stores/redis/README.md)              | Redis-backed atomic policies           | Production            |
| [`@limitkit/postgres`](./packages/stores/postgres/README.md)        | Postgres-backed durable policies       | Production            |
| [`@limitkit/memory`](./packages/stores/memory/README.md)            | In-memory policies                     | Development / testing |
| [`@limitkit/express`](./packages/adapters/express/README.md)        | Express middleware                     | Optional              |
| [`@limitkit/nest`](./packages/adapters/nest/README.md)              | NestJS guard and decorators            | Optional              |
| [`@limitkit/ai`](./packages/integrations/ai/README.md)              | LLM token budgets and usage extraction | Optional              |
| [`@limitkit/otel`](./packages/integrations/observability/README.md) | OpenTelemetry traces and metrics       | Optional              |

## Common recipes

### Login protection

Rate limit by IP to block brute-force attempts:

```ts
{ name: "login", key: (req) => "ip:" + req.ip, policy: slidingWindow({ window: 60, limit: 5 }) }
```

### Expensive endpoints

Charge more tokens for compute-heavy routes:

```ts
{
  name: "costly",
  key: (req) => "acc:" + req.user.id,
  cost: (req) => req.path === "/generate" ? 10 : 1,
  policy: tokenBucket({ refillRate: 5, capacity: 1000 }),
}
```

### SaaS plan-based limits

Apply different policies per subscription tier:

```ts
{
  name: "plan",
  key: (ctx) => "acc:" + ctx.user.id,
  policy: (ctx) => ctx.user.plan === "pro"
    ? gcra({ burst: 1000, interval: 30 })
    : gcra({ burst: 100, interval: 60 }),
}
```

### Rules that only apply sometimes

Use `when` to apply a rule only in some contexts, such as an authenticated route, a feature flag, or a specific path:

```ts
{
  name: "admin-writes",
  when: (req) => req.user?.role === "admin" && req.method !== "GET",
  key: (req) => "acc:" + req.user.id,
  policy: tokenBucket({ refillRate: 1, capacity: 20 }),
}
```

### One quota, several rules

Give rules the same `bucket` when they must share a single allowance. Here, reads and writes drain the same per-tenant budget:

```ts
{ name: "tenant-reads",  bucket: "tenant", key: (c) => "t:" + c.tenantId, cost: 1, policy: tokenBucket({ refillRate: 10, capacity: 600 }) }
{ name: "tenant-writes", bucket: "tenant", key: (c) => "t:" + c.tenantId, cost: 5, policy: tokenBucket({ refillRate: 10, capacity: 600 }) }
```

### Either-or limits with rule groups

An entry in `rules` can be a group instead of a rule. The top-level array is an implicit `all`; use `any` for "allow if either budget has room":

```ts
rules: [
  {
    name: 'global',
    key: 'global',
    policy: fixedWindow({ window: 1, limit: 1000 }),
  },
  {
    mode: 'any',
    name: 'quota', // reported as failedRule if every child rejects
    rules: [
      {
        name: 'per-user',
        key: (c) => 'u:' + c.userId,
        policy: tokenBucket({ refillRate: 5, capacity: 100 }),
      },
      {
        name: 'per-org',
        key: (c) => 'o:' + c.orgId,
        policy: tokenBucket({ refillRate: 50, capacity: 1000 }),
      },
    ],
  },
];
```

- `all`: every child must allow (the default behaviour).
- `any`: allowed if any child allows, rejected only if every child rejects. Every child that allows is charged, so use `when` on a child for a lazy fallback.
- A nested group that rejects charges nothing inside it: in `any(all(a, b), c)`, if `b` rejects and `c` allows, only `c` is charged.
- Groups nest, and take an optional `when`. Children skipped by `when` are neutral; a group with nothing evaluated allows.
- Rules that share a `bucket` can't sit in different branches of an `any`; that throws `BadArgumentsException`. Move the shared rule out: `all(shared, any(a, b))`.
- `result.rules` stays flat and in order, and ends at the rule that rejected the request. `failedRule` is the group's `name`, or the first rejected child if the group is unnamed.

## AI / LLM rate limiting

A request is a poor unit for an LLM API: one call can cost a hundred tokens or a hundred thousand, and a frontier model's tokens can cost twenty times a small model's. [`@limitkit/ai`](./packages/integrations/ai/README.md) budgets by what a call actually costs.

It reads token counts out of a provider response and turns a budget into the token-bucket policy that expresses it. It depends only on `@limitkit/core`. Responses are read structurally, so you don't need a provider SDK.

```ts
import { RateLimiter } from '@limitkit/core';
import { InMemoryStore, tokenBucket } from '@limitkit/memory';
import { extractOpenAIUsage, monthlyTokenBudget } from '@limitkit/ai';

const limiter = new RateLimiter({
  store: new InMemoryStore(),
  rules: [
    {
      name: 'monthly-tokens',
      key: (ctx) => 'acc:' + ctx.userId,
      cost: (ctx) => ctx.tokens,
      policy: tokenBucket(monthlyTokenBudget({ tokens: 1_000_000 })),
    },
  ],
});

const completion = await openai.chat.completions.create({ ... });
const usage = extractOpenAIUsage(completion);

const result = await limiter.consume({ userId, tokens: usage.totalTokens });
```

`monthlyTokenBudget`, `weeklyTokenBudget`, and `sessionTokenBudget` exist because a token bucket's `refillRate` is **tokens per second**, and converting a budget by hand is easy to get wrong: 1M tokens a month is `0.386` tokens/second. Miss that by five orders of magnitude and you get a limiter that looks configured but never limits.

### Reading usage from any provider

`extractOpenAIUsage`, `extractAnthropicUsage`, `extractOllamaUsage`, and `extractHuggingFaceUsage` all return the same shape, so one rule works across providers:

```ts
{
  (inputTokens, outputTokens, totalTokens, cachedInputTokens);
}
```

The normalization matters because OpenAI counts cached prompt tokens inside `prompt_tokens`, while Anthropic's `input_tokens` **excludes** them. Charging the raw field from both silently undercounts every cached Anthropic call.

### Weighting by model

One budget can cover a whole model lineup. Users can spend it on many cheap calls or a few expensive ones:

```ts
cost: modelWeightedCost({
  weights: { 'gpt-4o': 10, 'gpt-4o-mini': 1 },
  defaultWeight: 10, // fail closed on a model you haven't priced
  model: (ctx) => ctx.model,
  tokens: (ctx) => ctx.usage.totalTokens,
});
```

### A budget can only refuse the next call, not this one

Token counts don't exist until the model has answered, so charging afterwards can only refuse the next call, not the one that overran. [`examples/llm-gateway`](./examples/llm-gateway) is a working gateway that deals with this by layering a per-IP limit and a per-plan burst limit (which run before the call and can refuse it outright) with a per-user token budget (which can't). A reserve/commit API that would let the budget check close that gap is proposed in [issue #27](https://github.com/alphatrann/limitkit/issues/27).

## Extending LimitKit

Most of LimitKit is an interface with a default implementation behind it. When a default doesn't fit, implement the interface yourself.

### A custom algorithm

An algorithm is a small class that holds a config, validates it, and computes the next state from the previous one. This "cooldown" lets one request pass, then enforces a fixed quiet period before the next:

```ts
import type { Algorithm, RateLimitRuleResult } from '@limitkit/core';
import type { InMemoryCompatible } from '@limitkit/memory';

interface CooldownConfig {
  name: 'cooldown';
  seconds: number;
}

class Cooldown
  implements Algorithm<CooldownConfig>, InMemoryCompatible<{ until: number }>
{
  constructor(readonly config: CooldownConfig) {}

  validate() {
    if (this.config.seconds <= 0) throw new Error('seconds must be > 0');
  }

  process(state: { until: number } | undefined, now: number) {
    const until = state?.until ?? 0;
    const allowed = now >= until;
    const next = allowed ? now + this.config.seconds * 1000 : until;
    return {
      state: { until: next },
      output: {
        allowed,
        limit: 1,
        remaining: 0,
        resetAt: next,
        availableAt: allowed ? undefined : until,
      } satisfies RateLimitRuleResult,
    };
  }
}

const cooldown = (seconds: number) =>
  new Cooldown({ name: 'cooldown', seconds });
```

It then drops into a rule like any built-in policy:

```ts
{ name: 'contact-form', key: (ctx) => 'ip:' + ctx.ip, policy: cooldown(30) }
```

`process()` is the in-memory contract. A Redis or Postgres algorithm implements that store's contract instead, usually with a Lua script or a SQL statement, so the read-modify-write stays atomic under concurrency.

### A custom observer

An observer is told what happens as `consume()` runs. Implement only the handlers you need. A handler that throws is caught and passed to `onObserverError`, so it can never break the rate-limit decision. This is the same interface [`@limitkit/otel`](./packages/integrations/observability/README.md) is built on.

```ts
import { RateLimiter } from '@limitkit/core';
import type { RateLimitObserver, LimitEventMap } from '@limitkit/core';

class RejectionAlerter implements RateLimitObserver {
  onConsumeReject({ event, result }: LimitEventMap['consume.reject']) {
    fetch(process.env.SLACK_WEBHOOK!, {
      method: 'POST',
      body: JSON.stringify({
        text: `rate limit hit: ${result.failedRule} (request ${event.id})`,
      }),
    }).catch(() => {});
  }
}

const limiter = new RateLimiter({
  store,
  rules,
  observers: [new RejectionAlerter()],
});
```

See [`examples/observability`](./examples/observability) for a running service that wires an observer to OpenTelemetry.

## Comparisons

[`express-rate-limit`](https://github.com/express-rate-limit/express-rate-limit) is the right choice for simple, Express-specific rate limiting: one global or per-IP limit as middleware, with minimal setup.

[`rate-limiter-flexible`](https://github.com/animir/node-rate-limiter-flexible) covers more storage backends and is solid for imperative use, where you instantiate a limiter per strategy and call each one manually.

LimitKit is for when you outgrow the imperative model because you have multiple overlapping rules, dynamic policies per context, weighted request costs, or plan-based limits. You declare a rule set instead of writing middleware logic.

## Contributing

Contributions are welcome. Read [`CONTRIBUTING.md`](./CONTRIBUTING.md) for development guidelines.

## License

MIT
