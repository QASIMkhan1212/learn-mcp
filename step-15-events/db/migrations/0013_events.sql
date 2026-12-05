-- Migration 0013: business events (step 15). One row per thing that happened (an order was created, a
-- monthly target was crossed). The row is written in the SAME transaction as the change it describes
-- (an "outbox"), so an event exists if and only if the change was saved. Delivery (queue, webhook) and
-- polling both read from here. Same file on every database.
CREATE TABLE events (
  org_id      text        NOT NULL,
  -- Position in the stream. Clients only ever see it inside an opaque cursor.
  seq         bigint      GENERATED ALWAYS AS IDENTITY,
  -- Stable and deterministic (for example evt_order_created_7), so recording the same event twice is a no-op
  -- and a receiver can drop a copy it has already seen.
  event_id    text        NOT NULL CHECK (length(event_id) BETWEEN 1 AND 128),
  name        text        NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
  occurred_at timestamptz NOT NULL DEFAULT now(),
  -- Small and made of ids and numbers: never full personal data, never free text a person typed.
  data        jsonb       NOT NULL CHECK (pg_column_size(data) < 4096),
  PRIMARY KEY (org_id, event_id),
  UNIQUE (seq)
);
CREATE INDEX events_org_seq_idx ON events (org_id, seq);

-- Append only: the connector can add and read events, never change or remove one.
GRANT SELECT, INSERT ON events TO stockroom_connector;

ALTER TABLE events ENABLE ROW LEVEL SECURITY;
ALTER TABLE events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON events
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
