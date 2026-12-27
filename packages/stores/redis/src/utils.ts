import { BadArgumentsException } from '@limitkit/core';

/**
 * Mirrors the guard in core's reducers: a cost above the limit can never
 * succeed, so it is a caller error, not a rate limit rejection.
 * @throws BadArgumentsException if `cost > limit`
 */
export function assertCostWithinLimit(cost: number, limit: number): void {
  if (cost > limit)
    throw new BadArgumentsException(
      `Cost must never exceed the limit, (cost=${cost}, limit=${limit})`,
    );
}
