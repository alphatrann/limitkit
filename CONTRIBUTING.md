# Contributing to LimitKit

Thanks for your interest in contributing to LimitKit! We welcome contributions of all kinds, including bug fixes, documentation improvements, new algorithms, and performance optimizations.

# Table of contents

- [Getting started](#getting-started)
- [Development setup](#development-setup)
- [Project structure](#project-structure)
- [Coding guidelines](#coding-guidelines)
- [Adding new algorithms](#adding-new-algorithms)
- [Adding new stores](#adding-new-stores)
- [Testing](#testing)
- [Submitting a pull request](#submitting-a-pull-request)

# Getting started

Before contributing, please:

1. Check existing **issues** to see if the problem has already been reported.
2. Open an **issue** for major features before implementing them.
3. Fork the repository and create a new branch for your changes.

# Development setup

Clone the repository:

```bash
git clone https://github.com/alphatrann/limitkit.git
cd limitkit
```

Install dependencies:

```bash
yarn install
```

Build packages:

```bash
yarn build
```

Run tests:

```bash
yarn test
```

# Project structure

LimitKit is a modular monorepo built with:

- Yarn Workspace
- Turborepo
- TypeScript

```
packages/
├───adapters/
│   ├───express/
│   │   ├───src/
│   │   │   ├───middlewares/
│   │   │   └───types/
│   │   └───__tests__/
│   ├───http/
│   │   ├───src/
│   │   │   ├───utils/
│   │   │   └───types/
│   │   └───__tests__/
│   └───nest/
│       └───libs/
│           └───limit/
│               ├───src/
│               │   ├───decorators/
│               │   ├───exceptions/
│               │   ├───guards/
│               │   └───types/
│               └───tests/
│                   ├───controllers/
│                   └───utils/
├───core/
│   ├───src/
│   │   ├───algorithms/
│   │   ├───exceptions/
│   │   ├───kernel/
│   │   ├───types/
│   │   └───utils/
│   ├───__mocks__/
│   └───__tests__/
├───integrations/
│   ├───ai/
│   │   ├───src/
│   │   │   ├───budgets/
│   │   │   ├───cost/
│   │   │   ├───extractors/
│   │   │   ├───types/
│   │   │   └───utils/
│   │   └───__tests__/
│   └───observability/      # published as @limitkit/otel
│       ├───src/
│       └───__tests__/
└───stores/
    ├───memory/
    │   ├───src/
    │   │   ├───algorithms/
    │   │   └───types/
    │   └───__tests__/
    ├───postgres/
    │   ├───sql/
    │   ├───src/
    │   │   ├───algorithms/
    │   │   └───types/
    │   └───__tests__/
    └───redis/
        ├───src/
        │   ├───algorithms/
        │   └───types/
        └───__tests__/

examples/                   # private, not published
├───llm-gateway/
│   └───src/
└───observability/
    └───src/
```

There are three package categories, and a new package belongs to exactly one:

- **`stores/`** persist rate limit state. They implement `Store`.
- **`adapters/`** bind LimitKit to a web framework.
- **`integrations/`** hold everything else that makes LimitKit easier to use with a
  specific ecosystem without being a store or an adapter. `@limitkit/ai` is the
  first: it turns LLM provider responses into rule costs. An integration depends
  on `@limitkit/core` and **not** on a store package, so it stays usable with
  any backend.

`examples/` holds runnable, private workspaces. They are never published and
never take a changeset.

Core design layers:

```
Application
     ↓
RateLimiter
     ↓
Store
     ↓
Algorithm
```

# Coding guidelines

Please follow these conventions:

### TypeScript

- Use **strict TypeScript types**
- Avoid `any` where possible
- Prefer **interfaces for public APIs**

### Code style

- Files and folders are named in **kebab case**
- Use descriptive variable names
- Keep functions small and focused
- Write JSDoc comments for public APIs

Example:

```ts
/**
 * Consume tokens from a rate limit policy
 */
consume(context: Request): Promise<ConsumeResult>
```

### Formatting and linting

Prettier and ESLint (`eslint.config.mjs`, `.prettierrc.json`) are configured at the repo root and cover every package:

```bash
yarn lint          # eslint . across the whole repo
yarn lint:fix       # eslint . --fix
yarn format         # prettier --write .
yarn format:check    # prettier --check .
```

`yarn typecheck` (`tsc --noEmit` per package via turbo) and `yarn lint` both run in CI (`.github/workflows/ci.yml`) on every PR. `@typescript-eslint/no-explicit-any` is a warning, not an error, and is acceptable for generic store/client interfaces.

# Adding new algorithms

LimitKit supports custom rate limiting algorithms. They must implement the `Algorithm` interface:

```ts
export class MyAlgorithm implements Algorithm<MyConfig> {
  constructor(public readonly config: MyConfig) {}

  validate(): void {
    if (this.config.limit <= 0) {
      throw new Error('limit must be positive');
    }
  }
}
```

If the algorithm supports in-memory execution, it may also implement `InMemoryCompatible<TState>`:

```ts
class MyInMemoryAlgorithm
  implements Algorithm<MyConfig>, InMemoryCompatible<MyState>
{
  process(
    state: MyState | undefined,
    now: number,
    cost: number = 1,
  ): { state: MyState; output: RateLimitResult } {
    return {
      state,
      output: {
        allowed: true,
        remaining: 100,
        reset: 1700000000,
      },
    };
  }
}
```

If `process` changes `state` in place instead of returning a new object, also implement `peek`, which returns the output without touching `state`. The store uses it to check a request before charging it.

If the algorithm supports Redis execution, it may also implement `RedisCompatible`:

```ts
class MyRedisAlgorithm implements RedisCompatible {
  luaScript = `
    -- Redis Lua script
  `;

  getLuaArgs(now: number, cost: number, shouldConsume = true) {
    return [now.toString(), cost.toString(), shouldConsume ? '1' : '0'];
  }
}
```

When `shouldConsume` is `false`, the script must return its result without writing anything. `RedisStore` runs it that way first to check every rule, then again to charge the ones that passed.

# Adding new stores

Stores control how rate limiting state is persisted. To write a custom one, implement the `Store` interface:

```ts
import { opsToCharge, type Store, type StoreRequest } from '@limitkit/core';

export class MyStore implements Store {
  constructor(private db: MyDatabase) {}

  async consume({ ops, gate, now }: StoreRequest) {
    return this.db.transaction(async (tx) => {
      // 1. Lock every key, in sorted order so two requests can't deadlock.
      await tx.lock(ops.map((op) => op.key).sort());

      // 2. Compute one result per op, in order, without writing.
      const results = await Promise.all(ops.map((op) => check(tx, op, now)));

      // 3. Write only what the gate lets through: nothing if it rejects.
      for (const i of opsToCharge(gate, results)) await charge(tx, ops[i], now);

      return results;
    });
  }

  // Optional. The result one op would get, without writing anything: no state
  // update, no TTL refresh, no sliding-window entry. Enables `limiter.peek()`.
  async peek(key, algorithm, now, cost) {
    return check(this.db, { key, algorithm, cost }, now);
  }
}
```

All three steps must be one atomic unit. If any op throws, write nothing. Each key appears once per call, because the limiter merges rules that share one.

Stores can integrate with systems like:

- Redis
- DynamoDB
- PostgreSQL
- MongoDB
- Cloudflare KV

# Testing

All contributions must include tests where appropriate.

Run tests:

```bash
yarn test
```

Testing guidelines:

- Test public APIs
- Test edge cases
- Mock external dependencies when possible

Redis and Postgres containers for testing are available at [compose.test.yml](./compose.test.yml). Feel free to add other databases if needed. Both services define a healthcheck, so `--wait` blocks until they're actually ready to accept connections:

```bash
docker compose -f compose.test.yml up -d --wait
```

CI (`.github/workflows/ci.yml`) runs `yarn lint`, `yarn typecheck`, `yarn build`, and `yarn test` (with these containers up) on every pull request to `master`.

Example test structure:

```
__tests__/
  rate-limiter.test.ts
  fixed-window.test.ts
  sliding-window.test.ts
```

In the NestJS adapter, unit and integration tests sit next to the file they test:

```
guards/
  limit.guard.test.ts
  limit.guard.ts
```

E2e tests go in a dedicated `tests/` folder inside `libs/limit/`:

```
libs/limit/
  src/
  tests/
```

# Submitting a pull request

1. Fork the repository
2. Create a new branch

```bash
git checkout -b feature/my-feature
```

3. Commit your changes

```bash
git commit -m "feat: add sliding window algorithm"
```

4. Push your branch

```bash
git push origin feature/my-feature
```

5. Open a **Pull Request** on GitHub

# Pull request guidelines

Please ensure:

- Tests pass
- Code follows project style
- Documentation is updated if needed
- Commits are clear and descriptive

Example commit messages:

```
feat: add sliding window counter algorithm
fix: correct reset time calculation
docs: update README examples
test: add middleware tests
```

# Code of conduct

Please be respectful and constructive in discussions.

This project aims to foster a welcoming and inclusive environment for all contributors.
