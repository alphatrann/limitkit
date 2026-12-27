# LimitKit Express Adapter

[![npm version](https://img.shields.io/npm/v/@limitkit/express)](https://www.npmjs.com/package/@limitkit/express)
[![downloads](https://img.shields.io/npm/dw/@limitkit/express)](https://www.npmjs.com/package/@limitkit/express)
[![license](https://img.shields.io/npm/l/@limitkit/express)](https://github.com/alphatrann/limitkit/blob/main/LICENSE)

Rate limiting for Express using LimitKit's policy-driven engine.

The middleware:

- lets you override global rules for particular routes
- returns 429 if the request is rejected
- automatically sets standard IETF rate limit headers

## Quick start

Install:

```bash
npm install @limitkit/express
```

## Basic setup

Declare one global `limiter` and pass it to every `limit` middleware call.

```ts
import express from 'express';
import { RateLimiter } from '@limitkit/core';
import { limit } from '@limitkit/express';
import { InMemoryStore, fixedWindow } from '@limitkit/memory';

const app = express();

const limiter = new RateLimiter({
  store: new InMemoryStore(),
  rules: [
    {
      name: 'global',
      key: (req) => 'ip:' + req.ip,
      policy: fixedWindow({
        window: 60,
        limit: 100,
      }),
    },
  ],
});

app.get('/', limit(limiter), (req, res) => {
  res.json({ ok: true });
});

app.listen(3000);
```

## Route-level overrides

To override or extend rules for a route, pass an object as the second argument to `limit`.

Route-level rules are merged with global rules by `name`:

- If a rule with the same `name` exists, it is overridden
- If the `name` is new, it is appended

```ts
app.get(
  '/api',
  limit(limiter, {
    rules: [
      {
        name: 'api',
        key: (req) => 'acc:' + req.user.id,
        policy: fixedWindow({
          window: 60,
          limit: 50,
        }),
      },
    ],
  }),
  (req, res) => {
    res.json({ ok: true });
  },
);
```

### Example

Given the following global rules:

```ts
const limiter = new RateLimiter({
  rules: [
    { name: "global", key: "global", policy: ... },
    { name: "user", key: (req) => "acc:" + req.user.id, policy: ... },
  ],
  store,
});
```

This route starts from the global rules, overrides `"user"`, and appends `"route"`, which is evaluated after `"global"` and `"user"`:

```ts
limit(limiter, {
  rules: [
    { name: "user", key: (req) => "acc:" + req.user.id, policy: stricterPolicy },
    { name: "route", key: "route", policy: ... },
  ],
});
```

The route ends up with these rules:

```ts
[
  { name: "global", ... }, // unchanged
  { name: "user", ... },   // overridden by route rule
  { name: "route", ... },  // appended
]
```

## Headers

The `limit` middleware sets two representations of the same information.

**Per-policy** headers are the structured fields from [draft-ietf-httpapi-ratelimit-headers](https://datatracker.ietf.org/doc/draft-ietf-httpapi-ratelimit-headers/). They have one list member per evaluated rule, so nothing is lost when several limits apply:

```
RateLimit: "per-ip";r=39;t=5, "per-user";r=490;t=54221
RateLimit-Policy: "per-ip";q=100, "per-user";q=1000
```

`r` = remaining, `t` = seconds to reset, `q` = quota. The window parameter (`w`) is not emitted.

**Single-policy** headers are the widely supported individual ones, derived from the one rule that binds the request first:

```
RateLimit-Limit
RateLimit-Remaining
Reset-After          # seconds until that rule fully resets
Retry-After          # only on a 429
```

Example on a rejected request:

```
RateLimit: "global";r=812;t=41, "per-ip";r=0;t=30
RateLimit-Policy: "global";q=1000, "per-ip";q=100
RateLimit-Limit: 100
RateLimit-Remaining: 0
Reset-After: 30
Retry-After: 30
```
