---
'@limitkit/redis': patch
---

A `cost` above the limit (`limit`, `capacity`, or `burst`) now throws `BadArgumentsException` in every built-in Redis algorithm, for both `consume` and `peek`. The memory and Postgres stores already did this. Before, Redis returned an ordinary rejection with an `availableAt` at which the request still couldn't succeed, and `fixedWindow` could allow the request when the previous window had just expired. If you compute `cost` per request, clamp it to the limit (for example `Math.min(cost, capacity)`) or handle the exception. Custom Redis algorithms are not affected.
