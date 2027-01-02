/**
 * Represents a Redis-compatible interface for algorithms
 */
export interface RedisCompatible {
  /**
   * The Lua script that checks one key and, unless told not to, charges it.
   *
   * It must write nothing when `shouldConsume` is `false`: no state, no TTL, no
   * new key. Both `peek()` and a `consume()` with several rules depend on this,
   * because `consume()` checks every rule that way before it charges any. A
   * script that writes anyway charges rejected requests and double-charges
   * allowed ones.
   *
   * With several rules the script is wrapped in a Lua function, so it may only
   * use `KEYS[1]` and the `ARGV` from {@link RedisCompatible.getLuaArgs}.
   */
  readonly luaScript: string;

  /**
   * The maximum number of requests that can be made
   */
  get limit(): number;

  /**
   * Get arguments to passed into the Lua script as an array of strings
   * @param now Current Unix timestamp in millisecond
   * @param cost The cost needed to perform a request
   * @param shouldConsume `false` makes the script a pure read (no writes, no
   *   TTL refresh); it is appended to the script's arguments as `"0"`; when `true` (the default)
   *   nothing is appended.
   */
  getLuaArgs(now: number, cost: number, shouldConsume?: boolean): string[];
}
