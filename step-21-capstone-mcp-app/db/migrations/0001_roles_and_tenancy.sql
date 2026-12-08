-- Migration 0001: the connector role, the tenant registry and per-company settings (Stockroom Inventory).
-- The same files run on the shared database AND on every dedicated (enterprise) database.
--
-- Two roles, on purpose: the OWNER role (DATABASE_URL, used by `npm run db:migrate`) changes tables and is never used by
-- the Worker; stockroom_connector is what the Worker connects as, through Hyperdrive. It has no BYPASSRLS and only the
-- grants each table's migration gives it (never DELETE or TRUNCATE).
-- It has no password here (never commit one): set it with `npm run db:connector-password`.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_connector') THEN
    CREATE ROLE stockroom_connector LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
END
$$;
ALTER ROLE stockroom_connector NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO stockroom_connector;

-- Which tier each company is on. A company with no row is on the shared tier.
CREATE TABLE tenants (
  org_id      text PRIMARY KEY,
  tier        text NOT NULL CHECK (tier IN ('shared', 'enterprise')),
  db_binding  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK ((tier = 'enterprise') = (db_binding IS NOT NULL))
);

-- Per-company settings: the same code serves every company, only the values differ.
CREATE TABLE company_settings (
  org_id      text PRIMARY KEY,
  currency    text        NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  -- A purchase order above this total needs a manager's approval; at or below it, any member may approve.
  approval_limit numeric(12,2) NOT NULL DEFAULT 0 CHECK (approval_limit >= 0),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

GRANT SELECT ON tenants TO stockroom_connector;
GRANT SELECT, INSERT ON company_settings TO stockroom_connector;
GRANT UPDATE (currency, approval_limit, updated_at) ON company_settings TO stockroom_connector;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['tenants', 'company_settings'] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %s USING (org_id = current_setting(''app.tenant_id'', true)) WITH CHECK (org_id = current_setting(''app.tenant_id'', true))', t);
  END LOOP;
END
$$;
