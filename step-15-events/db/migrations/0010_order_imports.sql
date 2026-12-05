-- Migration 0010: bulk order imports (step 12). `imports` is one row per import, `import_rows` one
-- row per CSV line that has been handled. The queue delivers a message AT LEAST once, so the
-- primary key (org_id, import_id, row_no) is what makes a retry safe: a row that is already
-- recorded is never handled twice. Same file on every database.
CREATE TABLE imports (
  org_id       text        NOT NULL,
  import_id    uuid        NOT NULL,
  started_by   text        NOT NULL,
  -- running: rows are still being handled. completed: every row is done or failed.
  -- refused: the person who started it lost the right to import, so the rest was NOT written.
  -- failed: the rows could not even be queued.
  status       text        NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'completed', 'refused', 'failed')),
  total_rows   integer     NOT NULL CHECK (total_rows BETWEEN 1 AND 500),
  rows_done    integer     NOT NULL DEFAULT 0,
  rows_failed  integer     NOT NULL DEFAULT 0,
  -- Why it was refused or failed. Fixed sentences written by the server, never CSV text.
  note         text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id),
  CHECK (rows_done >= 0 AND rows_failed >= 0 AND rows_done + rows_failed <= total_rows)
);

CREATE TABLE import_rows (
  org_id     text    NOT NULL,
  import_id  uuid    NOT NULL,
  row_no     integer NOT NULL CHECK (row_no >= 2), -- the line in the CSV file (line 1 is the header)
  status     text    NOT NULL CHECK (status IN ('done', 'failed')),
  order_id   integer,
  reason     text,
  PRIMARY KEY (org_id, import_id, row_no),
  FOREIGN KEY (org_id, import_id) REFERENCES imports (org_id, import_id),
  CHECK ((status = 'done' AND order_id IS NOT NULL AND reason IS NULL) OR (status = 'failed' AND order_id IS NULL AND reason IS NOT NULL))
);

GRANT SELECT, INSERT ON imports, import_rows TO stockroom_connector;
-- Column-level UPDATE: the consumer may move an import along, never change who owns it.
GRANT UPDATE (status, rows_done, rows_failed, note, updated_at) ON imports TO stockroom_connector;

ALTER TABLE imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE imports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON imports
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE import_rows FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON import_rows
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
