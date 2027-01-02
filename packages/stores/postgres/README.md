# `@limitkit/postgres`

[![npm version](https://img.shields.io/npm/v/@limitkit/postgres)](https://www.npmjs.com/package/@limitkit/postgres)
[![downloads](https://img.shields.io/npm/dw/@limitkit/postgres)](https://www.npmjs.com/package/@limitkit/postgres)
[![license](https://img.shields.io/npm/l/@limitkit/postgres)](https://github.com/alphatrann/limitkit/blob/main/LICENSE)

Postgres-backed store and durable rate limiting policies for LimitKit.

It's for teams that already run Postgres and don't want to run Redis just for rate limiting. State survives restarts, and you can query it with plain SQL.

Each request is one SQL transaction that locks every key it uses. Results stay correct under high concurrency, and a rejected request charges nothing.

## Installation

```bash
npm install @limitkit/core @limitkit/postgres pg
```

## Quick start

```ts
import { RateLimiter } from '@limitkit/core';
import { PostgresStore, initSchema, fixedWindow } from '@limitkit/postgres';
import { Pool } from 'pg';

const pool = new Pool();

// Convenience for quick starts / local dev / tests. Production users should
// prefer their own migration pipeline pointed at the files in sql/ instead.
await initSchema(pool);

const limiter = new RateLimiter({
  store: new PostgresStore(pool),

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

Each key has one anchor row in `rate_limit_state`, plus a row in a per-algorithm child table that references it. Sliding Window has no single state row, so it stores one row per accepted request in `sliding_window_log` instead.

`limiter.consume()` handles all your rules in a single transaction, at Postgres's default `READ COMMITTED` isolation level:

1. Lock: upsert the anchor row of every key, in sorted order.
2. Check: work out every rule's result without writing anything. This uses the same functions as `@limitkit/memory`, imported from `@limitkit/core`, so both stores behave the same. Sliding Window is the exception and has its own implementation.
3. Charge: if the request passes, write the new state of the rules being charged.
4. Commit. If anything throws, roll back, so nothing is charged.

```
app instances → transaction (lock, check, charge) → Postgres → decision
```

The anchor row is the only lock. Because every request locks its keys in the same order, two requests can't deadlock, even if their rules are listed in a different order.

## Hot keys and pool size

A key stays locked until the whole request commits, not just while that one rule is checked. If every request shares a key, such as a global limit, those requests run one at a time, and each waiting request holds a pooled connection.

Size your `pg.Pool` for this. If a global limit gets very heavy traffic, Redis is a better fit for it.

## Pruning

Postgres has no per-row TTL the way Redis does, so idle keys accumulate forever unless you delete them. The library does **not** do this automatically. Call `pruneOlderThan` from your own cron or scheduled job:

```ts
import { pruneOlderThan } from '@limitkit/postgres';

// delete anchor rows (and their child rows, via ON DELETE CASCADE)
// that haven't been touched in the last 7 days
await pruneOlderThan(pool, 7 * 24 * 60 * 60 * 1000);
```

It skips rows that a request has locked, since those are in use, so it is safe to run under live traffic.

If you prune with your own SQL instead, for example from `pg_cron`, skip locked rows too. A plain `DELETE` can deadlock with a request that holds several keys.

```sql
DELETE FROM limitkit.rate_limit_state
WHERE id IN (
  SELECT id FROM limitkit.rate_limit_state
  WHERE updated_at < now() - interval '7 days'
  FOR UPDATE SKIP LOCKED
);
```

## Schema provisioning

The numbered files in `sql/` (shipped in the published package) are the canonical DDL. If you'd rather not use `initSchema()`, run them in order with your own migration tool (Flyway, node-pg-migrate, Prisma migrate, ...).

**Upgrading from 1.x:** run `sql/002_fractional_timestamps.sql`, or call `initSchema()` again. It keeps existing state. Without it, a policy whose timing isn't a whole number of milliseconds, such as `shapingLeakyBucket({ capacity: 100, leakRate: 3 })`, makes `consume()` throw.

```ts
import { initSchema } from '@limitkit/postgres';

await initSchema(pool); // idempotent, safe to call on every boot
await initSchema(pool, 'my_custom_schema'); // custom schema name
```

Schema names are validated against a strict identifier allowlist before being used, since Postgres doesn't support parameterized identifiers.

## What's included

### Store

```ts
import { Pool } from 'pg';
import { PostgresStore } from '@limitkit/postgres';

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
});

new PostgresStore(pool);
```

### Policies

`@limitkit/postgres` includes implementations of common rate limiting strategies. All your policies have to use the algorithm functions below, imported from `@limitkit/postgres`:

```ts
import { fixedWindow } from '@limitkit/postgres';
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

Create a store and a traffic shaper, then call `store.consume` with the shaper as its only op. It returns one result per op. The result's `availableAt` tells you when to run the job. The shaper rejects once its queue is full, so check `allowed` first.

```ts
import { Pool } from 'pg';
import { PostgresStore, shapingLeakyBucket } from '@limitkit/postgres';

const pool = new Pool();
const store = new PostgresStore(pool);

const shaper = shapingLeakyBucket({
  capacity: 100,
  leakRate: 2, // requests per second
});

// somewhere in code
const now = Date.now();
const [result] = await store.consume({
  ops: [{ key, algorithm: shaper, cost: 1 }],
  gate: 0, // index of the op that decides the request
  now,
});
// schedule execution based on `availableAt`
if (result.allowed) setTimeout(() => handleJob(), result.availableAt - now);
```

#### GCRA

```ts
gcra({ burst: 5, interval: 1 });
```
