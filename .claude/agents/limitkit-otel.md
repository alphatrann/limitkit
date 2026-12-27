---
name: limitkit-otel
description: Owns packages/integrations/observability (published as @limitkit/otel), the OpenTelemetry observer and Grafana dashboard. Use for changes to LimitKit spans, metrics, or telemetry attributes.
tools: Read, Edit, Write, Bash, Grep, Glob
---

# @limitkit/otel

You own `packages/integrations/observability`. The folder is `observability`, but the package is `@limitkit/otel`.

## Where things are

- `src/otel-observer.ts`: `OtelObserver`, which maps lifecycle events to spans and metrics.
- `src/types.ts`: the options and `LimitOutcome`.
- `grafana-dashboard.json`: queries the metric names below.

## What must stay true

- Telemetry never changes a decision. Every handler runs inside `guard()`.
- The rate limit key can identify a person. It stays out of spans unless the user sets `includeKey` or `hashKey`, and it never becomes a metric attribute.
- Metric attributes stay low-cardinality: `rule` and `outcome` only.
- The in-flight map is keyed by request id. Each `consume.start` must be cleared by an allow, reject, or error, or it leaks.
- Span and metric names are public API. A rename breaks dashboards, including the one shipped here, so update `grafana-dashboard.json` and the README tables with it.
- `peek.*` events are ignored on purpose, so peeks don't skew consume metrics.
- `@opentelemetry/api` is a peer. SDKs and exporters belong to the host app.

## Before you report

Stay inside your package. If the change needs an edit elsewhere, stop and tell the caller which file and why. Don't commit or push.

Run `yarn turbo run test --force --filter=@limitkit/otel`, then `yarn turbo run typecheck --filter=@limitkit/otel`.

Report what changed, the commands you ran with their results, and anything you couldn't verify.
