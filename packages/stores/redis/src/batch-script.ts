import { Algorithm, AlgorithmConfig, StoreRequest } from '@limitkit/core';
import { RedisCompatible } from './types';

export type RedisAlgorithm = Algorithm<AlgorithmConfig> & RedisCompatible;

/**
 * Build one Lua script, and its JSON plan (`ARGV[1]`), that checks every op
 * without writing, evaluates the gate, then writes only the charged ops.
 *
 * Each algorithm's script becomes a function that is called once per op with
 * that op's own `KEYS` and `ARGV`. The scripts are sorted so that the same set
 * of algorithms always gives the same source, and so the same cached SHA.
 *
 * @returns The script replies with one `{allowed, remaining, resetAt, availableAt}`
 * per op.
 */
export function buildBatch({ ops, gate, now }: StoreRequest<RedisAlgorithm>): {
  script: string;
  plan: string;
} {
  const sources = [
    ...new Set(ops.map(({ algorithm }) => algorithm.luaScript)),
  ].sort();
  const plan = {
    gate,
    ops: ops.map(({ algorithm, cost }) => ({
      fn: sources.indexOf(algorithm.luaScript) + 1,
      check: algorithm.getLuaArgs(now, cost, false),
      write: algorithm.getLuaArgs(now, cost, true),
    })),
  };
  return { script: wrap(sources), plan: JSON.stringify(plan) };
}

// The newline before `end` matters: a script may finish on a `--` comment.
// `charge` must decide exactly as `opsToCharge` in @limitkit/core does.
const wrap = (sources: string[]) => `
local fns = {
${sources.map((source) => `function(KEYS, ARGV)\n${source}\nend`).join(',\n')}
}
local plan = cjson.decode(ARGV[1])

local results = {}
for i, op in ipairs(plan.ops) do
  results[i] = fns[op.fn]({ KEYS[i] }, op.check)
  -- redis.error_reply() returns instead of raising: stop before any write
  if results[i].err then return results[i] end
end

-- Returns the ops to write under a gate, or nil if it rejects
local function charge(gate)
  if type(gate) == "number" then
    local allowed = results[gate + 1][1]
    if allowed and tonumber(allowed) ~= 0 then return { gate + 1 } end
    return nil
  end
  local charged = {}
  local passed = false
  for _, child in ipairs(gate.rules) do
    local ops = charge(child)
    if ops then
      passed = true
      for _, i in ipairs(ops) do charged[#charged + 1] = i end
    elseif gate.mode == "all" then
      return nil
    end
  end
  if gate.mode == "any" and not passed then return nil end
  return charged
end

-- Rules that share a bucket put the same op in the gate twice: write it once
local written = {}
for _, i in ipairs(charge(plan.gate) or {}) do
  if not written[i] then
    written[i] = true
    results[i] = fns[plan.ops[i].fn]({ KEYS[i] }, plan.ops[i].write)
  end
end

return results
`;
