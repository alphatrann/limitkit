---
name: limitkit-impl
description: Implement a planned LimitKit change, including code, tests, docs, build, Docker-backed test services, and bugfixing. Use after a plan/issue exists (from limitkit-plan) or when given direct implementation instructions.
---

# limitkit-impl

Turns a plan (an issue from `limitkit-plan`, or the user's instructions) into tested code. It stops before changesets, commits, and pushes, which belong to `limitkit-release`.

## 1. Load context

If there's an issue, run `gh issue view <n>` and build the design it agreed on. If the code proves the design wrong, say so before you change course.

## 2. Hand each package to its agent

Each package has a subagent that knows its invariants:

| Agent               | Owns                                  |
| ------------------- | ------------------------------------- |
| `limitkit-core`     | `packages/core`                       |
| `limitkit-memory`   | `packages/stores/memory`              |
| `limitkit-redis`    | `packages/stores/redis`               |
| `limitkit-postgres` | `packages/stores/postgres`            |
| `limitkit-http`     | `packages/adapters/http`              |
| `limitkit-express`  | `packages/adapters/express`           |
| `limitkit-nest`     | `packages/adapters/nest`              |
| `limitkit-ai`       | `packages/integrations/ai`            |
| `limitkit-otel`     | `packages/integrations/observability` |

- For a small change in one package, read its agent file and do the work yourself.
- For work across packages, finish and build `core` first, since the others compile against its `dist/`. Then run the store agents in parallel, then the adapters. `http` goes before `express` and `nest`.
- You keep the shared files: root `package.json`, `yarn.lock`, `compose.test.yml`, root docs, and `examples/`. Two agents never edit the same file.
- Give each agent the goal, the exact signatures it builds against, the files in scope, and the check that proves it's done. Tell parallel agents not to run container-backed tests. You run those afterwards, one suite at a time.
- Read every diff yourself. An agent's report is not evidence.

## 3. Write the code

- Settle the types and the stored state before the logic.
- Validate where data enters: `validate()` for algorithm configs, parse functions for provider responses and database rows. Trust the types after that.
- Follow `CONTRIBUTING.md`: kebab-case files, strict TypeScript, JSDoc on public API.
- An algorithm change isn't finished until memory, Redis, and Postgres agree on it. Reuse the reducers in `packages/core/src/kernel` in any store that can run JavaScript.
- Prefer the smallest diff. Remove what the change makes obsolete in the same pass.

For a bug, reproduce it with a failing test first. Trace it to the first wrong decision and fix it there, then look for the same fault in the other stores. A clamp or a swallowed error that hides the symptom isn't a fix.

## 4. Test behavior

- Go through the public API (`limiter.consume`, `store.consume`, an HTTP request) and assert what a caller sees. Work out the expected value from the requirement, not by running the code under test.
- Pass `now` explicitly instead of sleeping.
- For store changes, cover concurrent requests on one key, and check that `peek` leaves state untouched.
- Tests live in `__tests__/` next to `src/`. In `adapters/nest`, unit tests sit beside the file they test and e2e tests go in `libs/limit/tests/`.

## 5. Prove it works

Start the containers for anything that touches Redis or Postgres. That includes the Express and Nest e2e tests:

```bash
docker compose -f compose.test.yml up -d --wait
```

Then, from the repo root:

```bash
yarn turbo run test --force --filter=@limitkit/<pkg>   # inner loop
yarn prettier --write <changed files>
yarn lint && yarn typecheck && yarn build
yarn turbo run test --force --concurrency=1            # full run
```

- **Go through turbo.** `yarn workspace @limitkit/<pkg> test` fails with `command not found: jest`, because `jest` and `tsup` are installed only at the root and turbo is what puts them on the path.
- **Build before testing dependents.** Packages import each other's `dist/`, so a core edit is invisible to them until you build core.
- **Use `--force` for the full run.** Turbo doesn't invalidate a package's cached tests when its dependencies change, so plain `yarn test` can replay an old pass.
- **Run one Redis suite at a time.** The Redis, Express, and Nest suites all flush the same database. Keep `--runInBand` in the store packages for the same reason.
- `no-explicit-any` is a warning here. Fix real failures, and don't skip tests or loosen lint rules to get to green.
- If you couldn't run something (Docker is down, say), report it as unverified.

The hooks in `.claude/settings.json` format edited files, and start the containers when a command names the Redis or Postgres package. They don't cover shell edits or the Express and Nest suites, so run the commands above yourself.

## 6. Update the docs

Update whichever of these describe what you changed: the package README, the root `README.md`, `CONTRIBUTING.md` for a new extension pattern, and `ROADMAP.md` when an item ships. Write plainly and lead with what the reader can do. Check that each code sample matches the real exports.

## 7. Hand off

If you started the containers and nobody needs them, run `docker compose -f compose.test.yml down`. Then report what changed, the commands you ran with their results, and anything unverified. Shipping is `limitkit-release`.
