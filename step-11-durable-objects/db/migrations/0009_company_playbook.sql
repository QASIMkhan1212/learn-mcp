-- Migration 0009: each company's playbook (step 10). Plain DATA that an admin types: a monthly
-- revenue target, product terms and sign-off steps. The server renders it into the company's
-- own skill as quoted data; nothing here is ever run or obeyed. Same file on every database.
CREATE TABLE company_playbook (
  org_id                  text PRIMARY KEY,
  monthly_revenue_target  numeric(14,2),
  product_terms           text[]        NOT NULL DEFAULT '{}',
  sign_off_steps          text[]        NOT NULL DEFAULT '{}',
  -- Goes up by one on every save, so the skill's version (and its digest) changes and a client
  -- that approved the old text asks again.
  version                 integer       NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at              timestamptz   NOT NULL DEFAULT now(),
  updated_by              text,
  CHECK (monthly_revenue_target IS NULL OR monthly_revenue_target >= 0),
  -- Tight limits again in the database (the tool checks first): the most a company can store.
  CHECK (cardinality(product_terms) <= 10 AND length(array_to_string(product_terms, E'\n')) <= 2200),
  CHECK (cardinality(sign_off_steps) <= 8 AND length(array_to_string(sign_off_steps, E'\n')) <= 1800)
);

GRANT SELECT, INSERT ON company_playbook TO stockroom_connector;
-- Column-level UPDATE: the connector may change the playbook but never move a row to another company.
GRANT UPDATE (monthly_revenue_target, product_terms, sign_off_steps, version, updated_at, updated_by) ON company_playbook TO stockroom_connector;

ALTER TABLE company_playbook ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_playbook FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_playbook
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
