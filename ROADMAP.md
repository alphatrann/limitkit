# Roadmap

This document tracks what's planned, in progress, and under consideration for LimitKit.

Each package is versioned on its own. Its `CHANGELOG.md` lists its releases.

## Planned

### Redis: Sentinel and Cluster

**Sentinel** (high availability / automatic failover): The existing `RedisStore` accepts any Redis-compatible client. `ioredis` supports Sentinel natively, so this likely already works. The goal is documentation and test coverage against a real Sentinel setup.

**Cluster** (horizontal sharding): A limiter with one rule works, because its key maps to one slot. A limiter with several rules runs them in one Lua script, so their keys need a shared hash tag (`{prefix}:key`) or Redis rejects the call with `CROSSSLOT`. The goal is test coverage against a real cluster.

### Fastify adapter (`@limitkit/fastify`)

Fastify is growing quickly and is underserved by existing rate limiting libraries. The adapter will follow the same shape as `@limitkit/express`: a plugin that wraps a `RateLimiter`, sets standard rate-limit headers, and supports route-level rule overrides via Fastify's decorator/hook system.

## Shipped

### Atomic multi-rule consume

`limiter.consume(ctx)` checks every rule and charges them in one atomic store call, so a rejected request charges no rule. Memory does it in one synchronous block, Redis in one Lua script, and PostgreSQL in one transaction. Custom stores implement the same `consume({ ops, gate, now })` contract; see [adding new stores](./CONTRIBUTING.md#adding-new-stores).

### `peek(ctx)`: evaluate rules without consuming

`limiter.peek(ctx)` reports what `consume(ctx)` would return without writing anything, backed by an optional `Store.peek` implemented by the memory, Redis (same Lua scripts, with a no-write flag), and PostgreSQL (plain `SELECT`, no lock) stores. Observers get `peek.*` events. See the [core README](./packages/core/README.md#peeking-without-consuming).

### PostgreSQL store (`@limitkit/postgres`)

A durable store for teams that don't run Redis. Each `consume()` is one transaction that locks one row per rule and runs the same reducers as the memory store. The sliding window keeps one row per request instead. See the [Postgres README](./packages/stores/postgres/README.md#how-it-works).

### Observability via OpenTelemetry (`@limitkit/otel`)

An observer interface on `RateLimiter` for emitting lifecycle events without coupling to a specific backend:

```ts
const limiter = new RateLimiter({
  store,
  rules,
  observers: [otelObserver()],
});
```

`RateLimiter.consume()` emits a `consume`-level root event plus per-rule
`start` / `allow` / `reject` / `error` events; each carries a shared request id
(also returned on `RateLimitResult.id`) and timing. A `RateLimitObserver` is a
plain object implementing whichever handlers it needs; register it via
`observers` above or `limiter.subscribe(observer)`. A throwing observer can never
break `consume()`.

`@limitkit/otel` is the first-party observer: one `limitkit.consume` root span
with a `limitkit.rule` child per rule, an `outcome`-tagged request counter, and
`consume()` / remaining-quota histograms. One OTel pipeline covers Prometheus
(via exporter), Grafana, Tempo, Jaeger, Datadog, Honeycomb, and, via the OTLP
log exporter, Loki, so there are no per-backend LimitKit packages.

A companion Grafana dashboard template ships in the package
(`packages/integrations/observability/grafana-dashboard.json`).

### AI & token tracking (`@limitkit/ai`)

Shipped as [`@limitkit/ai`](./packages/integrations/ai/README.md) rather than as documentation: token-usage extractors for OpenAI, Anthropic, Ollama, and Hugging Face; `monthlyTokenBudget` / `weeklyTokenBudget` / `sessionTokenBudget` presets over `tokenBucket`; and `modelWeightedCost` for model-tiered cost weighting. [`examples/llm-gateway`](./examples/llm-gateway) combines a monthly token quota with per-IP and per-plan burst limits.

Follow-up: **reserve / commit** (below), which the example works around today.

## Under consideration

**Reserve / commit (two-phase consume).** An LLM call's cost isn't known until it returns, so a budget can only be charged after the fact, by which point refusing is pointless. The workaround is to reserve an estimate up front and charge the overage afterwards, but LimitKit cannot release the unused part of an over-estimate, so users are overcharged for short responses.

A two-phase API would close this:

```ts
const reservation = await limiter.reserve(ctx, estimatedCost);
if (!reservation.allowed) return 429;

const actual = await callModel();
await reservation.commit(actual.tokensUsed); // releases the difference
```

Open questions: what happens to a reservation that is never committed (a TTL, presumably), and whether `commit` may exceed the reservation. This applies well beyond LLMs, to any operation whose true cost is known only after it runs.

**MongoDB store.** Follows the same store interface as `@limitkit/postgres`. Lower priority since Redis covers most distributed use cases, but useful for teams already running Mongo.

**MySQL store.** Same as above.

**Hono adapter.** For edge and serverless environments (Cloudflare Workers, Deno). Hono's request/response model differs from Node.js enough to warrant careful design before committing.

**Dry-run mode.** Evaluate all rules without consuming counters, returning which would fail. Useful for monitoring, canary rule rollouts, and testing configurations against live traffic without enforcing them.

**`@limitkit/testing`.** A mock store and test helpers for writing unit tests against rate-limited code without a real Redis or Postgres instance.

**`limitkit` meta-package.** A single `npm install limitkit` that re-exports `@limitkit/core` and `@limitkit/memory`, lowering friction for first-time users.

## Not planned

**Custom dashboard UI.** OpenTelemetry + Grafana is the right tool here. A dashboard UI has a significant ongoing cost and less ecosystem leverage than a single OTel integration.

**Adaptive / auto-tuning rate limits.** Out of scope. LimitKit's model is explicitly declarative, and dynamic limit adjustment based on system load belongs in the application layer.
