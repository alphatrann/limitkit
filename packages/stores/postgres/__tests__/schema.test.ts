import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { Pool } from 'pg';
import {
  fixedWindow,
  gcra,
  initSchema,
  PostgresStore,
  pruneOlderThan,
} from '../src';
import { consumeOne } from '../test-utils';

describe('schema', () => {
  let pool: Pool;

  beforeAll(() => {
    pool = new Pool({
      host: process.env.POSTGRES_HOST ?? 'localhost',
      port: Number(process.env.POSTGRES_PORT ?? 5432),
      user: 'limitkit',
      password: 'limitkit',
      database: 'limitkit',
    });
  });

  afterAll(async () => {
    await pool.end();
  });

  it('initSchema is idempotent (safe to run twice)', async () => {
    await initSchema(pool);
    await expect(initSchema(pool)).resolves.not.toThrow();

    const { rows } = await pool.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'limitkit' ORDER BY table_name`,
    );

    const tableNames = rows.map((r) => r.table_name);
    expect(tableNames).toEqual(
      expect.arrayContaining([
        'rate_limit_state',
        'token_bucket_state',
        'fixed_window_state',
        'sliding_window_counter_state',
        'leaky_bucket_state',
        'shaping_leaky_bucket_state',
        'gcra_state',
        'sliding_window_log',
        'custom_state',
      ]),
    );
  });

  it('rejects invalid schema names', async () => {
    await expect(initSchema(pool, 'bad; schema')).rejects.toThrow();
  });

  describe('sql files', () => {
    const SQL_DIR = join(__dirname, '../sql');
    const SCHEMA = 'limitkit_sql_files';
    const runFile = (file: string) =>
      pool.query(
        readFileSync(join(SQL_DIR, file), 'utf8').replace(
          /\blimitkit\b/g,
          SCHEMA,
        ),
      );
    const columns = async (schema: string) =>
      (
        await pool.query(
          `SELECT table_name, column_name, data_type, is_nullable
           FROM information_schema.columns WHERE table_schema = $1
           ORDER BY table_name, ordinal_position`,
          [schema],
        )
      ).rows;
    const drop = () => pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);

    beforeEach(drop);
    afterEach(drop);

    it('produce the same tables as initSchema', async () => {
      await initSchema(pool);
      for (const file of readdirSync(SQL_DIR).sort()) await runFile(file);

      expect(await columns(SCHEMA)).toEqual(await columns('limitkit'));
    });

    it('initSchema upgrades a 1.x schema and keeps its state', async () => {
      await runFile('001_init.sql');
      const store = new PostgresStore(pool, SCHEMA);
      const whole = gcra({ burst: 3, interval: 1 });
      const fractional = gcra({ burst: 3, interval: 1 / 3 });
      await consumeOne(store, 'whole', whole, 1_000_000, 2);
      await expect(
        consumeOne(store, 'fractional', fractional, 1_000_000),
      ).rejects.toThrow('bigint');

      await initSchema(pool, SCHEMA);

      const { allowed, remaining } = await consumeOne(
        store,
        'whole',
        whole,
        1_000_000,
      );
      expect({ allowed, remaining }).toEqual({ allowed: true, remaining: 0 });
      expect(
        (await consumeOne(store, 'fractional', fractional, 1_000_000)).allowed,
      ).toBe(true);
    });
  });

  describe('pruneOlderThan', () => {
    beforeEach(async () => {
      await initSchema(pool);
      await pool.query('TRUNCATE limitkit.rate_limit_state CASCADE');
    });

    it('deletes anchor rows (and cascades to children) older than the cutoff', async () => {
      const store = new PostgresStore(pool);
      const limiter = fixedWindow({ window: 60, limit: 10 });

      await consumeOne(store, 'stale-key', limiter, Date.now());

      await pool.query(
        "UPDATE limitkit.rate_limit_state SET updated_at = now() - interval '2 days' WHERE key = $1",
        ['stale-key'],
      );

      const deleted = await pruneOlderThan(pool, 24 * 60 * 60 * 1000);
      expect(deleted).toBe(1);

      const { rows } = await pool.query(
        'SELECT count(*)::int AS count FROM limitkit.rate_limit_state WHERE key = $1',
        ['stale-key'],
      );
      expect(rows[0].count).toBe(0);

      const { rows: childRows } = await pool.query(
        'SELECT count(*)::int AS count FROM limitkit.fixed_window_state',
      );
      expect(childRows[0].count).toBe(0);
    });

    it('keeps anchor rows updated more recently than the cutoff', async () => {
      const store = new PostgresStore(pool);
      const limiter = fixedWindow({ window: 60, limit: 10 });

      await consumeOne(store, 'fresh-key', limiter, Date.now());

      const deleted = await pruneOlderThan(pool, 24 * 60 * 60 * 1000);
      expect(deleted).toBe(0);

      const { rows } = await pool.query(
        'SELECT count(*)::int AS count FROM limitkit.rate_limit_state WHERE key = $1',
        ['fresh-key'],
      );
      expect(rows[0].count).toBe(1);
    });
  });
});
