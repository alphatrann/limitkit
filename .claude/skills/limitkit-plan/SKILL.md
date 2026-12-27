---
name: limitkit-plan
description: Turn on plan mode, explore the LimitKit monorepo, weigh architectural options, and file the resulting implementation plan as a GitHub issue. Use before writing code for a new algorithm, store, adapter, or any non-trivial change to LimitKit.
---

# limitkit-plan

Produces an approved plan and a GitHub issue. No code changes.

## 1. Enter plan mode

Call `EnterPlanMode` if you aren't already in it.

## 2. Ground the plan in the code

State the goal and the smallest change that meets it. Then read:

- `ROADMAP.md`. If the item is there, start from its design and note where you differ. Check it against the code first, because shipped items can linger under "Planned".
- The closest prior art: `packages/stores/postgres` for a store, `packages/adapters/express` for an adapter, `packages/integrations/ai` for an integration, `packages/core/src/kernel` plus one implementation per store for an algorithm.
- `.claude/agents/limitkit-<package>.md` for each package involved. Each one lists that package's invariants.

## 3. Find the blast radius

A change often breaks something a symbol search won't show:

| If you change                                          | It also reaches                                                                                                                                    |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `core/src/types` (`Store`, `Algorithm`, results)       | Every store, both adapters, `http`, `otel`, and users' own stores. New members must be optional, as `Store.peek` is, or the change is breaking.    |
| A reducer in `core/src/kernel`                         | Memory and Postgres call it. Redis has its own copy of the logic in Lua, which needs the same change by hand.                                      |
| Sliding window (exact log)                             | It has no kernel. Memory, Redis, and Postgres each have a separate implementation.                                                                 |
| `addConfigToKey`, or the fields of an algorithm config | Every stored key. Live Redis and Postgres counters reset once on upgrade, so the changeset must say so.                                            |
| Lifecycle events                                       | `events.ts`, `observer.ts`, and `OBSERVER_METHOD` in `rate-limiter.ts`, then `@limitkit/otel`.                                                     |
| `packages/adapters/http`                               | Express bundles it and Nest copies it in at build time, so both ship the change.                                                                   |
| `stores/postgres/sql/001_init.sql`                     | `buildInitSql` in `schema.ts` repeats the DDL. Existing databases also need a migration, because `CREATE TABLE IF NOT EXISTS` won't alter a table. |

Then name the one fact the change is safe because of ("the script writes nothing when `shouldConsume` is 0"), and the test that would prove it.

## 4. Compare two shapes

Start with the data: what state is stored per key, and who owns it. Sketch two different designs as types and signatures, not prose. Pick the one where each piece of state has one owner and callers need to know least. Decline scope that doesn't earn its place, and say so.

The plan covers:

- **Packages** touched or added, and the agent that owns each.
- **Public API**, and whether it breaks anyone. This sets the changeset bump.
- **Atomicity**, for a store: how a read-modify-write stays safe under concurrent requests for one key. Redis uses one Lua script. Postgres locks one anchor row per transaction.
- **Tests**: the behavior each one proves, and which need the containers in `compose.test.yml`.
- **Order**: small steps that each end in a passing check. Core goes first, then stores, then adapters and integrations.
- **Docs** to update.

## 5. Get approval, then file the issue

Call `ExitPlanMode` with the plan. After approval, file it with `gh issue create`:

- Title in the style of merged PRs, e.g. `feat: add PostgreSQL store (@limitkit/postgres)`.
- Labels from `gh label list`. Don't invent new ones.
- Body: Motivation, Design, Blast radius, Files touched, Test plan, Open questions. Link the `ROADMAP.md` section rather than copying it.

An issue is public. Show the user the title and body first, unless they already approved filing it.
