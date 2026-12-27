# `@limitkit/http`

## Overview

This internal package holds the code shared by LimitKit adapters such as `@limitkit/express` and `@limitkit/nest`.

> Do not publish this package to `npm` or any other package registry.

## Structure

```
http/
├───src/
│   ├───index.ts
│   ├───utils/
│   └───types/
├───package.json
├───jest.config.js
└───__tests__/
```

## Roles

`@limitkit/http` contains these utility functions:

- [`mergeRules`](./src/utils/merge-rules.ts) merges global and local rules, so a route or controller can override global rules.
- [`mostRestrictive`](./src/utils/most-restrictive.ts) selects the rule that binds a request first: lowest absolute `remaining`, tie-broken by later `resetAt` then lower `limit`. It fills the single-policy headers.
- [`toRateLimitField`](./src/utils/structured-rate-limit.ts) / [`toRateLimitPolicyField`](./src/utils/structured-rate-limit.ts) serialise the `RateLimit` / `RateLimit-Policy` structured fields ([draft-ietf-httpapi-ratelimit-headers](https://datatracker.ietf.org/doc/draft-ietf-httpapi-ratelimit-headers/)), one member per evaluated rule.
- [`toRateLimitHeaders`](./src/utils/to-rate-limit-headers.ts) returns the full header object: the per-policy `RateLimit` / `RateLimit-Policy` fields plus the single-policy `RateLimit-Limit` / `RateLimit-Remaining` / `Reset-After` / `Retry-After` headers.

## Build

Since this is an internal package, the public adapters build its source code **inline**.

Express.js does this in [`tsup.config.ts`](../express/tsup.config.ts).

A `tsup` build breaks dependency injection in NestJS, so the [`build.js`](../nest/build.js) script does this instead:

1. Copy `http/src` to `nest/libs/limit/src/http`
2. Resolve all the imports in NestJS source code from `@limitkit/http` to `@limitkit/nest/http`. This works because `tsconfig.json` includes:

```json
{
  "compilerOptions": {
    "paths": {
      "@limitkit/nest": ["libs/limit/src/index.ts"],
      "@limitkit/nest/*": ["libs/limit/src/*"]
    }
    // other configuration
  }
}
```

3. Run `nest build` to export to `dist/`
4. Revert the imports back to `@limitkit/http`
5. Delete `nest/libs/limit/src/http` directory
