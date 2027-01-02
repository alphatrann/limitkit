---
'@limitkit/redis': patch
'@limitkit/postgres': patch
---

Fix policies whose timing isn't a whole number of milliseconds, such as `shapingLeakyBucket({ capacity: 3, leakRate: 3 })` or `gcra({ burst: 3, interval: 1 / 3 })`. On Postgres they made `consume` throw. On Redis, `shapingLeakyBucket` let through fewer requests than its capacity, and some `gcra` intervals and window lengths threw. Both stores now give the same answers as the memory store.

**Postgres needs a migration for this:** run `sql/002_fractional_timestamps.sql`, or call `initSchema()` again. It changes four timestamp columns from `BIGINT` to `DOUBLE PRECISION` and keeps existing state. Until you run it, whole-millisecond policies keep working and fractional ones still throw.
