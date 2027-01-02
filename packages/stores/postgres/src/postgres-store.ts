import {
  Algorithm,
  AlgorithmConfig,
  opsToCharge,
  RateLimitRuleResult,
  Store,
  StoreRequest,
} from '@limitkit/core';
import { assertValidSchemaName } from './schema';
import {
  isPostgresLogCompatible,
  PostgresCompatible,
  PostgresLogCompatible,
  PostgresPoolClientLike,
  PostgresPoolLike,
} from './types';

/** An algorithm `PostgresStore` can run. */
type PostgresAlgorithm = Algorithm<AlgorithmConfig> &
  (PostgresCompatible<any> | PostgresLogCompatible);

/**
 * Postgres-based implementation of the Store interface.
 *
 * Provides durable, SQL-transaction-backed rate limiting using Postgres as
 * the shared state backend. Every row-state algorithm (Fixed Window,
 * Sliding Window Counter, Token Bucket, Leaky Bucket, Shaping Leaky Bucket,
 * GCRA) shares one execution path parameterized by the `PostgresCompatible`
 * contract each algorithm implements; Sliding Window uses a bespoke
 * row-per-request log instead (see `PostgresLogCompatible`).
 *
 * ## Transaction protocol
 *
 * Each `consume()` call is one transaction on one pooled client, at the
 * default `READ COMMITTED` isolation level:
 *
 * 1. Lock: for each op, in sorted key order, `INSERT ... ON CONFLICT (key) DO
 *    UPDATE ... RETURNING id` creates or locks the key's anchor row in
 *    `rate_limit_state`.
 * 2. Check: compute every op's result without writing. Row-state algorithms
 *    read their child row and run the pure `process()` reducer (shared with
 *    `@limitkit/memory` via `@limitkit/core`'s kernel); log algorithms run
 *    `peekLog()`.
 * 3. Charge: write only the ops that `opsToCharge()` returns. Row-state
 *    algorithms upsert the state from step 2; log algorithms run
 *    `processLog()`.
 * 4. Commit, release the client, return one result per op. If anything throws,
 *    roll back, so no op is charged and no anchor row is created.
 *
 * The anchor row is the only lock. Child and log rows are written only by a
 * transaction that holds their anchor, so reading them needs no `FOR UPDATE`.
 *
 * One transaction locks a row per op. Two requests can't deadlock because they
 * all lock in the same order, and `pruneOlderThan` skips locked rows instead of
 * waiting for them. Code that locks anchor rows any other way, such as a plain
 * `DELETE`, can deadlock with `consume()`.
 *
 * ## Hot keys and pool size
 *
 * A key stays locked, and its request holds a pooled connection, until the whole
 * request commits, not just while that key is checked. A key that every request
 * shares, such as a global limit, therefore runs those requests one at a time,
 * and the waiting ones hold connections too. Size your pool for that, or keep
 * very hot global limits in Redis.
 *
 * @implements {Store}
 */
export class PostgresStore implements Store {
  private readonly schema: string;

  /**
   * @param pool A `pg.Pool`-like connection pool.
   * @param schema Schema name to use (default `"limitkit"`). Validated
   * against a strict identifier allowlist at construction time, since
   * Postgres doesn't support parameterized identifiers.
   */
  constructor(
    private readonly pool: PostgresPoolLike,
    schema: string = 'limitkit',
  ) {
    assertValidSchemaName(schema);
    this.schema = schema;
  }

  async consume({
    ops,
    gate,
    now,
  }: StoreRequest<PostgresAlgorithm>): Promise<RateLimitRuleResult[]> {
    for (const { algorithm } of ops) algorithm.validate();

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      // Every process must lock in the same order, or two requests can deadlock.
      const lockOrder = [...ops.keys()].sort((a, b) =>
        ops[a].key < ops[b].key ? -1 : 1,
      );
      const stateIds: number[] = [];
      for (const i of lockOrder) {
        const anchor = await client.query<{ id: number | string }>(
          `INSERT INTO "${this.schema}".rate_limit_state (key, algorithm)
           VALUES ($1, $2)
           ON CONFLICT (key) DO UPDATE SET updated_at = now()
           RETURNING id`,
          [ops[i].key, ops[i].algorithm.config.name],
        );
        stateIds[i] = Number(anchor.rows[0].id);
      }

      const results: RateLimitRuleResult[] = [];
      const states: unknown[] = [];
      for (const [i, { algorithm, cost }] of ops.entries()) {
        const { state, output } = await this.check(
          client,
          stateIds[i],
          algorithm,
          now,
          cost,
        );
        results.push(output);
        states.push(state);
      }

      for (const i of opsToCharge(gate, results)) {
        const { algorithm, cost } = ops[i];
        if (isPostgresLogCompatible(algorithm)) {
          const table = `"${this.schema}".${algorithm.logTable}`;
          results[i] = await algorithm.processLog(
            client,
            table,
            stateIds[i],
            now,
            cost,
          );
        } else {
          await this.saveRowState(client, stateIds[i], algorithm, states[i]);
        }
      }

      await client.query('COMMIT');
      return results;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Returns the result one op would get right now: plain `SELECT`s with no
   * transaction, no lock, no anchor upsert, and no write to the child table or
   * log. A key that has never been consumed is read as fresh state and is not
   * created.
   */
  async peek<TConfig extends AlgorithmConfig>(
    key: string,
    algorithm: Algorithm<TConfig> &
      (PostgresCompatible<any> | PostgresLogCompatible),
    now: number,
    cost: number = 1,
  ): Promise<RateLimitRuleResult> {
    algorithm.validate();

    const client = await this.pool.connect();
    try {
      const anchor = await client.query<{ id: number | string }>(
        `SELECT id FROM "${this.schema}".rate_limit_state WHERE key = $1`,
        [key],
      );
      const stateId = anchor.rows[0] ? Number(anchor.rows[0].id) : -1;

      return (await this.check(client, stateId, algorithm, now, cost)).output;
    } finally {
      client.release();
    }
  }

  /**
   * Compute one op's result without writing. For a row-state algorithm, also
   * returns the state to save if the op is charged.
   */
  private async check(
    client: PostgresPoolClientLike,
    stateId: number,
    algorithm: PostgresCompatible<any> | PostgresLogCompatible,
    now: number,
    cost: number,
  ): Promise<{ state?: unknown; output: RateLimitRuleResult }> {
    if (isPostgresLogCompatible(algorithm)) {
      const table = `"${this.schema}".${algorithm.logTable}`;
      return {
        output: await algorithm.peekLog(client, table, stateId, now, cost),
      };
    }

    const existing = await client.query<Record<string, any>>(
      `SELECT ${algorithm.selectColumns} FROM "${this.schema}".${algorithm.table} WHERE state_id = $1`,
      [stateId],
    );
    const prevState = existing.rows[0]
      ? algorithm.fromRow(existing.rows[0])
      : undefined;
    return algorithm.process(prevState, now, cost);
  }

  private async saveRowState<TState>(
    client: PostgresPoolClientLike,
    stateId: number,
    algorithm: PostgresCompatible<TState>,
    state: TState,
  ): Promise<void> {
    const row = algorithm.toRow(state);
    const columns = Object.keys(row);
    const values = columns.map((column) => row[column]);
    const insertPlaceholders = columns.map((_, i) => `$${i + 2}`).join(', ');
    const updateSet = columns
      .map((column) => `${column} = EXCLUDED.${column}`)
      .join(', ');

    await client.query(
      `INSERT INTO "${this.schema}".${algorithm.table} (state_id, ${columns.join(', ')})
       VALUES ($1, ${insertPlaceholders})
       ON CONFLICT (state_id) DO UPDATE SET ${updateSet}`,
      [stateId, ...values],
    );
  }
}
