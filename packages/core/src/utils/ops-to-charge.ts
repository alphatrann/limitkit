import { Gate, RateLimitRuleResult } from '../types';

/**
 * Decide which ops of a {@link StoreRequest} to write.
 *
 * Every passing op is charged, except those inside a group that rejected: in
 * `any(all(a, b), c)`, if `b` rejects and `c` passes, only `c` is charged.
 *
 * @param gate - The request's gate
 * @param results - One result per op, computed without writing
 * @returns Indexes of the ops to write, each at most once. Empty when the
 * request is rejected.
 */
export function opsToCharge(
  gate: Gate,
  results: RateLimitRuleResult[],
): number[] {
  // Rules that share a stored key put the same op in the gate more than once.
  return [...new Set(charge(gate, results))];
}

function charge(gate: Gate, results: RateLimitRuleResult[]): number[] | null {
  if (typeof gate === 'number') return results[gate].allowed ? [gate] : null;
  const passed = gate.rules
    .map((child) => charge(child, results))
    .filter((ops) => ops !== null);
  const allowed =
    gate.mode === 'all'
      ? passed.length === gate.rules.length
      : passed.length > 0;
  return allowed ? passed.flat() : null;
}
