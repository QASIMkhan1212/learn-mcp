-- Migration 0012: what the Tasks extension needs from a report run (step 14).
--   needs_confirmation: a large report waits for the person who started it to say yes (MCP task status input_required).
--   cancelled: the person (or an admin) cancelled the task, or declined, or was removed while it waited.
--   order_count: how many orders the year has, counted before reading, so progress can say "page 3 of about 12".
-- Same file on every database.
ALTER TABLE sales_reports DROP CONSTRAINT sales_reports_status_check;
ALTER TABLE sales_reports ADD CONSTRAINT sales_reports_status_check
  CHECK (status IN ('running', 'needs_confirmation', 'pending_approval', 'published', 'refused', 'expired', 'failed', 'cancelled'));
ALTER TABLE sales_reports ADD COLUMN order_count integer CHECK (order_count >= 0);
GRANT UPDATE (order_count) ON sales_reports TO stockroom_connector;
