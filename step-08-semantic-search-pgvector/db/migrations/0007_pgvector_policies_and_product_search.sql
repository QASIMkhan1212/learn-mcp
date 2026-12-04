-- Migration 0007: search by meaning. pgvector, policy passages, product description embeddings.
-- Runs on the shared database AND every dedicated one (db:migrate:all), like every migration.
--
-- Everything here follows the rules of step 6: org_id in every key, row-level security
-- ENABLED and FORCED with USING and WITH CHECK, and the connector role gets only the
-- rights its tools need.

CREATE EXTENSION IF NOT EXISTS vector;

-- One row per policy document. Replacing a document means deleting its row and
-- inserting the new version (see add_policy_document).
CREATE TABLE policy_documents (
  org_id       text        NOT NULL,
  document_id  text        NOT NULL CHECK (document_id ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  title        text        NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id)
);

-- One row per rule ("passage"): the text, the line of the document it came from (the
-- citation), and its embedding. The dimension must match the model: bge-m3 gives 1,024.
CREATE TABLE policy_passages (
  org_id       text    NOT NULL,
  document_id  text    NOT NULL,
  line         integer NOT NULL CHECK (line >= 1),
  content      text    NOT NULL CHECK (length(content) BETWEEN 1 AND 2000),
  embedding    vector(1024) NOT NULL,
  PRIMARY KEY (org_id, document_id, line),
  FOREIGN KEY (org_id, document_id) REFERENCES policy_documents (org_id, document_id) ON DELETE CASCADE
);

-- Products can be found by meaning from their descriptions. Both columns are filled by
-- `npm run embed`, which runs as the owner role. The Worker only reads them.
ALTER TABLE products ADD COLUMN description text CHECK (length(description) <= 1000);
ALTER TABLE products ADD COLUMN embedding vector(1024);

GRANT SELECT ON policy_documents, policy_passages TO stockroom_connector;
-- Admins replace documents through the add_policy_document tool: delete the old version, add the new.
GRANT INSERT, DELETE ON policy_documents, policy_passages TO stockroom_connector;
-- products was already granted SELECT in step 6; the new columns are covered by that table-level grant.

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['policy_documents', 'policy_passages'] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s USING (org_id = current_setting(''app.tenant_id'', true)) WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      t);
  END LOOP;
END
$$;
