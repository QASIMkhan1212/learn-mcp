-- Migration 0011: the sales reports the generate_sales_report Workflow produces (step 13).
-- One row per Workflow run: report_id IS the Workflow instance id, so every step that writes it
-- can be repeated safely (the primary key and the status guards in the UPDATEs make a retry a no-op).
-- The row also records who owns the run, which is how the tools decide who may see it. Same file on every database.
CREATE TABLE sales_reports (
  org_id        text        NOT NULL,
  report_id     uuid        NOT NULL,
  requested_by  text        NOT NULL,
  year          integer     NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  -- running: the Workflow is reading and computing. pending_approval: finished, waiting for an admin.
  -- published: approved and published. refused: someone lost the right to continue, so it was NOT published.
  -- expired: nobody approved in time. failed: a step kept failing.
  status        text        NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'pending_approval', 'published', 'refused', 'expired', 'failed')),
  stage         text,
  pages_read    integer     NOT NULL DEFAULT 0 CHECK (pages_read >= 0),
  summary       jsonb,
  -- Fixed sentences written by the server, never data text.
  note          text,
  approved_by   text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  published_at  timestamptz,
  PRIMARY KEY (org_id, report_id),
  CHECK (summary IS NULL OR length(summary::text) <= 20000),
  CHECK (status <> 'published' OR (summary IS NOT NULL AND approved_by IS NOT NULL AND published_at IS NOT NULL))
);

GRANT SELECT, INSERT ON sales_reports TO stockroom_connector;
-- Column-level UPDATE: a run may move along, but never change its company or its owner.
GRANT UPDATE (status, stage, pages_read, summary, note, approved_by, updated_at, published_at) ON sales_reports TO stockroom_connector;

ALTER TABLE sales_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_reports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON sales_reports
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
