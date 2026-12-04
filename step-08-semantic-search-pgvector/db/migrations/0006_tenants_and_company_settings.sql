-- Migration 0006: which tier each company is on, and each company's own settings.
-- This same file runs on the shared database AND on every dedicated (enterprise)
-- database (`npm run db:migrate:all`), so every database has the same schema.

-- The tenant registry. A company with no row is on the shared tier. An enterprise
-- company names the Hyperdrive binding of its own database. Only the owner role
-- changes this table (`npm run db:set-tier`); the Worker may only read its own row.
CREATE TABLE tenants (
  org_id      text PRIMARY KEY,
  tier        text NOT NULL CHECK (tier IN ('shared', 'enterprise')),
  db_binding  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  -- An enterprise company must say where its database is; a shared one must not.
  CHECK ((tier = 'enterprise') = (db_binding IS NOT NULL))
);

-- Per-company settings and limits: the same code serves every company, only the values differ.
CREATE TABLE company_settings (
  org_id                   text PRIMARY KEY,
  currency                 text          NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start_month  integer       NOT NULL DEFAULT 1 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  sales_threshold          numeric(12,2) NOT NULL DEFAULT 0 CHECK (sales_threshold >= 0),
  updated_at               timestamptz   NOT NULL DEFAULT now()
);

GRANT SELECT ON tenants TO stockroom_connector;
GRANT SELECT, INSERT ON company_settings TO stockroom_connector;
-- Column-level UPDATE: the connector may change the settings but never move a row to another company.
GRANT UPDATE (currency, fiscal_year_start_month, sales_threshold, updated_at) ON company_settings TO stockroom_connector;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['tenants', 'company_settings'] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s USING (org_id = current_setting(''app.tenant_id'', true)) WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      t);
  END LOOP;
END
$$;
