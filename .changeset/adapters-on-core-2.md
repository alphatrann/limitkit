---
'@limitkit/express': major
'@limitkit/nest': major
---

Now built on `@limitkit/core` 2, where a rejected request charges no rule. The adapter's own API is unchanged, but it only works with 2.x stores: upgrade it together with `@limitkit/core` and your store package. With a 1.x store, every request fails with an error that says to upgrade the store.
