-- Migration 0003: plans, billing and usage limits (step 20). Same file on every database.
--
--   plans            the three plans and their limits. Reference data: no company, nothing to leak, read-only for the connector.
--   company_billing  which plan each company is on, as Stripe last told us.
--   billing_refs     the ids Stripe knows a company by (a Checkout session, a customer, a subscription). The webhook has no
--                    signed-in company, so it finds the company here and nowhere else (never from Stripe metadata).
--   stripe_events    every Stripe event that was applied, so an event is processed once.

CREATE TABLE plans (
  plan          text    PRIMARY KEY CHECK (plan IN ('free', 'pro', 'team')),
  monthly_calls integer NOT NULL CHECK (monthly_calls > 0),
  -- Importing orders and running reports in the background are paid features.
  background    boolean NOT NULL,
  sort_order    integer NOT NULL UNIQUE
);
INSERT INTO plans (plan, monthly_calls, background, sort_order) VALUES ('free', 200, false, 1), ('pro', 5000, true, 2), ('team', 50000, true, 3);
GRANT SELECT ON plans TO stockroom_connector;

CREATE TABLE company_billing (
  org_id                 text        PRIMARY KEY,
  plan                   text        NOT NULL REFERENCES plans (plan),
  -- Stripe's own word for the subscription: active, trialing, past_due, canceled, unpaid ...
  status                 text        NOT NULL DEFAULT 'none' CHECK (length(status) <= 40),
  -- The `created` time (seconds) of the newest Stripe event applied. An older event is ignored.
  last_event_created     bigint      NOT NULL DEFAULT 0,
  updated_at             timestamptz NOT NULL DEFAULT now()
);
-- UPDATE only where the webhook needs it, and never on org_id.
GRANT SELECT, INSERT ON company_billing TO stockroom_connector;
GRANT UPDATE (plan, status, last_event_created, updated_at) ON company_billing TO stockroom_connector;

CREATE TABLE billing_refs (
  ref        text        PRIMARY KEY CHECK (length(ref) BETWEEN 1 AND 255),
  org_id     text        NOT NULL,
  kind       text        NOT NULL CHECK (kind IN ('checkout_session', 'customer', 'subscription')),
  -- The plan the company asked for when the Checkout session was created (checkout_session rows only).
  plan       text        REFERENCES plans (plan),
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX billing_refs_org_idx ON billing_refs (org_id, kind);
GRANT SELECT, INSERT ON billing_refs TO stockroom_connector;

CREATE TABLE stripe_events (
  org_id     text        NOT NULL,
  event_id   text        NOT NULL CHECK (length(event_id) BETWEEN 1 AND 255),
  type       text        NOT NULL,
  applied    boolean     NOT NULL,
  created    bigint      NOT NULL,
  PRIMARY KEY (org_id, event_id)
);
GRANT SELECT, INSERT ON stripe_events TO stockroom_connector;

ALTER TABLE company_billing ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_billing FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_billing
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE stripe_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE stripe_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON stripe_events
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- billing_refs has ONE extra way in: the webhook sets app.billing_lookup to the Stripe id it was told about and can then
-- read exactly that row (to learn the company). It cannot list, and it cannot write: WITH CHECK is the company alone.
ALTER TABLE billing_refs ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing_refs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON billing_refs
  USING (org_id = current_setting('app.tenant_id', true) OR ref = current_setting('app.billing_lookup', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
