-- Keep fractions of a millisecond in timestamps derived from a rule's config.
-- shapingLeakyBucket({ leakRate: 3 }) spaces requests 333.33 ms apart, which a
-- BIGINT column rejects.
--
-- Safe to run multiple times, and keeps existing state. Each statement briefly
-- locks its table and rewrites it the first time.

ALTER TABLE limitkit.fixed_window_state
  ALTER COLUMN window_start TYPE DOUBLE PRECISION;
ALTER TABLE limitkit.sliding_window_counter_state
  ALTER COLUMN window_start TYPE DOUBLE PRECISION;
ALTER TABLE limitkit.shaping_leaky_bucket_state
  ALTER COLUMN next_free_at TYPE DOUBLE PRECISION;
ALTER TABLE limitkit.gcra_state
  ALTER COLUMN tat TYPE DOUBLE PRECISION;
