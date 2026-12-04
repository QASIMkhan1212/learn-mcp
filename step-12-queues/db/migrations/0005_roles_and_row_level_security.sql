-- Migration 0005: a least-privilege connector role and row-level security (RLS).
--
-- Two roles, on purpose:
--   * the OWNER role (the one in DATABASE_URL, used by `npm run db:migrate`) creates
--     and changes tables. Nothing the Worker does ever uses it.
--   * stockroom_connector is what the Worker connects as, through Hyperdrive. It can
--     read every business table and add orders, and nothing else: no UPDATE, no
--     DELETE, no TRUNCATE, no schema changes, no BYPASSRLS.
--
-- The role has no password here (a password must never be committed). Set it once
-- with `npm run db:connector-password`.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_connector') THEN
    CREATE ROLE stockroom_connector LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
END
$$;
-- Re-assert the dangerous attributes every time, in case someone changed them by hand.
ALTER ROLE stockroom_connector NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

-- Nobody but the owner may create objects in these schemas.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public, staging TO stockroom_connector;

-- Reads on every business table (staging copies included), writes only where a tool needs them.
GRANT SELECT ON categories, customers, products, orders, order_items TO stockroom_connector;
GRANT SELECT ON ALL TABLES IN SCHEMA staging TO stockroom_connector;
GRANT INSERT ON orders, order_items TO stockroom_connector;
-- (No UPDATE, DELETE or TRUNCATE anywhere. TRUNCATE ignores row-level security, so the
--  only safe rule is that no role the Worker uses may hold it. schema_migrations is
--  not granted at all.)

-- Row-level security on every business table: ENABLE turns it on, FORCE applies it to
-- the table's owner too. The policy has no "TO role", so it covers every role. USING
-- filters the rows a query can see; WITH CHECK refuses rows written for another company.
-- current_setting(..., true) returns NULL when no company is set, so a query that forgot
-- to say whose rows it wants sees nothing at all.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'categories', 'customers', 'products', 'orders', 'order_items',
    'staging.flat_sales', 'staging.sales_1nf', 'staging.orders_2nf', 'staging.order_lines_2nf'
  ] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s USING (org_id = current_setting(''app.tenant_id'', true)) WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      t);
  END LOOP;
END
$$;
