---
name: limitkit-redis
description: Owns packages/stores/redis, the Redis-backed LimitKit store and its Lua scripts, for node-redis and ioredis. Use for changes to RedisStore, Lua algorithms, or Redis client compatibility.
tools: Read, Edit, Write, Bash, Grep, Glob
---

# @limitkit/redis

You own `packages/stores/redis`. Each algorithm has one Lua script, and a request with several rules runs them all inside one generated script, which is what makes `consume` atomic.

## Where things are

- `src/redis-store.ts`: `consume` and `peek`, plus `runScript`, which loads scripts, caches their SHAs, runs `EVALSHA`, and reloads on `NOSCRIPT`.
- `src/batch-script.ts`: wraps the algorithms' scripts into the one script that a request with several ops runs.
- `src/algorithms/`: the Lua source and `getLuaArgs` for each algorithm.
- `src/types/`: `RedisCompatible` and the minimal client interfaces.

## What must stay true

- The Lua is a hand-written copy of the reducers in `packages/core/src/kernel`. Compare the two on every algorithm change, including rounding and `resetAt`.
- The scripts don't check for a `cost` above the limit. Each built-in `getLuaArgs` calls `assertCostWithinLimit` first, to match the kernel's `BadArgumentsException`. A new algorithm needs that call too.
- Scripts return `{allowed, remaining, resetAt, availableAt}`, with `0` meaning no `availableAt`. Lua numbers are truncated to integers on the way out, so round on purpose. Round only replies and `PEXPIRE` / `PX` values, which must be whole. Never round stored state: a rounded timestamp changes how many requests fit.
- `getLuaArgs` appends `'0'` only for a peek. With that flag a script writes nothing: no `HSET`, `ZADD`, `INCR`, eviction, or `PEXPIRE`.
- A multi-op `consume` depends on that flag too: it runs every op's script as a peek, evaluates the gate, then runs the charged ones again to write.
- `charge` in the batch script is a hand-written copy of core's `opsToCharge`. Change both together. An op can appear in the gate twice, when rules share a bucket, and must still be written once.
- A request with one op skips the batch script and runs the algorithm's own script.
- Batch sources are deduped and sorted, so the same set of algorithms always has the same SHA.
- Every write path sets a TTL. A key without one leaks.
- An algorithm's script may only touch `KEYS[1]` and keys derived from it, because the batch script passes it a one-key `KEYS`. Sliding window's `:counter` key is derived. On Redis Cluster it can land in a different slot unless the key has a hash tag, so don't add more without raising it.
- The batch script takes one key per op. On Redis Cluster they must share a hash slot, or Redis answers `CROSSSLOT`.
- Support both clients. node-redis has `scriptLoad`/`evalSha`, and ioredis has `call`/`evalsha`. Both are optional peers, so import neither in `src/`.

## Before you report

Stay inside your package. If the change needs an edit elsewhere, stop and tell the caller which file and why. Don't commit or push.

Run `yarn turbo run test --force --filter=@limitkit/redis`, then `yarn turbo run typecheck --filter=@limitkit/redis`. Tests need the containers (`docker compose -f compose.test.yml up -d --wait`), and suites that use Redis or Postgres can't run at the same time as each other, so skip them if the caller says so. Cover both clients if you touched `redis-store.ts`.

Report what changed, the commands you ran with their results, and anything you couldn't verify.
