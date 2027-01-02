---
'@limitkit/core': major
'@limitkit/memory': major
'@limitkit/redis': major
'@limitkit/postgres': major
---

A rejected request no longer charges any rule. `limiter.consume(ctx)` now checks every rule and charges them in one atomic store call, so a client blocked by one rule can't burn through the quota of the others by retrying. Inside an `any` group, every child that allows is charged, and a nested group that rejects charges nothing. `result.rules`, `failedRule`, response headers, event order and stored keys are unchanged, so code that only calls `limiter.consume(ctx)` needs no edits. Upgrade `@limitkit/core`, your store package and your adapter together.

What to check when you upgrade:

- **Custom stores and direct `store.consume` calls:** the signature is now `consume({ ops, gate, now })` and returns one result per op. Core exports `opsToCharge` to decide what to write; `CONTRIBUTING.md` has an example. Creating a limiter with a 1.x store throws an error that says to upgrade it.
- **Resolvers:** every rule's `when`, `policy`, `key` and `cost` now run before the store call, even when an earlier rule rejects. To keep a cheap check in front of an expensive lookup, put it in its own limiter.
- **Rules sharing a `bucket`:** they are charged once for the sum of their costs. `consume` throws `BadArgumentsException` if the sum is above the limit, or if an `any` group separates the rules.
- **Observers:** rule events are emitted together after the store call, so per-rule durations no longer measure one rule's work. If the store throws, every rule in the call gets a `rule.error`.
- **Redis Cluster:** a limiter's rules now run in one script, so their keys need a shared hash tag, or Redis answers `CROSSSLOT`.
- **Custom algorithms:** a Redis script must write nothing when `shouldConsume` is `false`, and an in-memory `process` that changes its `state` argument must also implement `peek`.
- **Postgres:** a request holds a lock on every key it uses until it commits. `pruneOlderThan` now skips locked rows; if you prune with your own SQL, add `FOR UPDATE SKIP LOCKED` as shown in the README.
