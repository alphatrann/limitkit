# `@limitkit/redis`

[![npm version](https://img.shields.io/npm/v/@limitkit/redis)](https://www.npmjs.com/package/@limitkit/redis)
[![downloads](https://img.shields.io/npm/dw/@limitkit/redis)](https://www.npmjs.com/package/@limitkit/redis)
[![license](https://img.shields.io/npm/l/@limitkit/redis)](https://github.com/alphatrann/limitkit/blob/main/LICENSE)

Redis-backed store and atomic rate limiting policies for LimitKit.

Use it in distributed systems, where multiple instances must share consistent rate limiting state.

Each request runs an atomic Lua script, which avoids race conditions and keeps results correct under high concurrency.

## Installation

```bash
npm install @limitkit/core @limitkit/redis redis
```

or, if your application uses ioredis:

```bash
npm install @limitkit/core @limitkit/redis ioredis
```

## Quick start

```ts
import { RateLimiter } from '@limitkit/core';
import { RedisStore, fixedWindow } from '@limitkit/redis';
import { createClient } from 'redis';

const client = createClient();
await client.connect();

const limiter = new RateLimiter({
  store: new RedisStore(client),

  rules: [
    {
      name: 'global',
      key: 'global',
      policy: fixedWindow({
        window: 60,
        limit: 100,
      }),
    },
  ],
});

await limiter.consume(ctx);
```

## How it works

Your Node.js app sends a Lua script to Redis, which executes it atomically. The result says whether the request should be allowed or rejected.

```
app instances → script → Redis → decision
```

## What's included

### Store

Create and pass a Redis client:

```ts
import { createClient } from 'redis';

const client = createClient({
  url: 'redis://localhost:6379', // set this in a .env file
});

await client.connect();

new RedisStore(client);
```

If TypeScript complains about a type mismatch, set the type of `client` to `RedisClientType`:

```ts
import { RedisClientType } from 'redis';

const client: RedisClientType = createClient();
```

You can also pass an ioredis client:

```ts
import Redis from 'ioredis';

const client = new Redis('redis://localhost:6379');

new RedisStore(client);
```

### Redis Cluster

A limiter checks and charges all of its rules in one script, so on Redis Cluster their keys must be in the same hash slot. If they aren't, Redis answers with a `CROSSSLOT` error. There are two ways to fix this:

- Put the same hash tag in every rule's `key`. Redis picks the slot from the part in braces, so these two rules always share one:

  ```ts
  rules: [
    {
      name: 'tenant',
      key: (ctx) => `{${ctx.tenantId}}`,
      policy: fixedWindow({ window: 60, limit: 1000 }),
    },
    {
      name: 'user',
      key: (ctx) => `{${ctx.tenantId}}:${ctx.userId}`,
      policy: fixedWindow({ window: 60, limit: 100 }),
    },
  ];
  ```

- Split the rules into separate limiters. Each limiter is then checked on its own, so a request that the second one rejects has already been charged by the first.

### Policies

`@limitkit/redis` includes implementations of common rate limiting strategies. All your policies have to use the algorithm functions below, imported from `@limitkit/redis`:

```ts
import { fixedWindow } from '@limitkit/redis';
```

#### Fixed Window

```ts
fixedWindow({ window: 60, limit: 100 });
```

#### Sliding Window

```ts
slidingWindow({ window: 60, limit: 100 });
```

#### Sliding Window Counter

```ts
slidingWindowCounter({ window: 60, limit: 100 });
```

#### Token Bucket

```ts
tokenBucket({ capacity: 100, refillRate: 5 });
```

#### Leaky Bucket

```ts
leakyBucket({ capacity: 100, leakRate: 5 });
```

#### Shaping Leaky Bucket

Shaping leaky bucket is typically used in worker queues, where it handles backpressure by delaying operations.

Create a store and a traffic shaper, then call `store.consume` with the shaper. The result's `availableAt` tells you when to run the job. The shaper rejects once its queue is full, so check `allowed` first.

This reduces backpressure when producers enqueue tasks faster than consumers can handle them.

```ts
import { createClient } from 'redis';
import { RedisStore, shapingLeakyBucket } from '@limitkit/redis';

const redis = createClient();
await redis.connect();

const shaper = shapingLeakyBucket({
  capacity: 100,
  leakRate: 2, // requests per second
});

const redisStore = new RedisStore(redis);

// somewhere in code
const now = Date.now();
const [result] = await redisStore.consume({
  ops: [{ key, algorithm: shaper, cost: 1 }],
  gate: 0,
  now,
});
// schedule execution based on `availableAt`
if (result.allowed) setTimeout(() => handleJob(), result.availableAt - now);
```

You can also create a `limiter` and call `consume`:

```ts
import { RateLimiter } from '@limitkit/core';
import { RedisStore, shapingLeakyBucket } from '@limitkit/redis';
import { createClient } from 'redis';

const redis = createClient();
await redis.connect();

const limiter = new RateLimiter({
  store: new RedisStore(redis),
  rules: [
    {
      name: 'queue',
      key: (ctx) => ctx.queue.name, // handle backpressure for all the job queues
      policy: shapingLeakyBucket({
        capacity: 200,
        leakRate: 4,
      }),
    },
  ],
});

// somewhere in code
const result = await limiter.consume(ctx);
if (result.allowed)
  setTimeout(() => handleJob(), result.rules[0].availableAt - Date.now());
```

#### GCRA

```ts
gcra({ burst: 5, interval: 1 });
```
