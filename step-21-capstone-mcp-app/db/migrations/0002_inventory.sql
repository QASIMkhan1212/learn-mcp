-- Migration 0002: Stockroom Inventory's business data, in third normal form.
--
--   suppliers            who we buy from
--   products             what we stock (one supplier each), with its reorder rule
--   stock_movements      every change to stock, append only. The stock level is NEVER stored: it is the sum of a
--                        product's movements, so it cannot drift out of step with them (3NF: no derived column).
--   purchase_orders      one order to one supplier
--   purchase_order_lines the products on it, with the unit cost at the time (a real fact, not derived)
--
-- Every table carries org_id and row-level security. Keys include org_id and every foreign key does too, so a row can
-- only ever point at a row of its own company. Ids come from identity columns.

CREATE TABLE suppliers (
  org_id         text    NOT NULL,
  supplier_id    integer GENERATED ALWAYS AS IDENTITY,
  name           text    NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  email          text    NOT NULL CHECK (length(email) <= 254),
  lead_time_days integer NOT NULL CHECK (lead_time_days BETWEEN 0 AND 365),
  payment_terms  text    NOT NULL DEFAULT 'Net 30' CHECK (length(payment_terms) <= 80),
  -- Free text typed by people: shown to the model as untrusted data.
  note           text    NOT NULL DEFAULT '' CHECK (length(note) <= 1000),
  PRIMARY KEY (org_id, supplier_id)
);

CREATE TABLE products (
  org_id         text    NOT NULL,
  product_id     integer GENERATED ALWAYS AS IDENTITY,
  sku            text    NOT NULL CHECK (sku ~ '^[A-Za-z0-9._-]{1,40}$'),
  name           text    NOT NULL CHECK (length(name) BETWEEN 1 AND 160),
  supplier_id    integer NOT NULL,
  unit_cost      numeric(12,2) NOT NULL CHECK (unit_cost >= 0),
  -- Reorder when stock falls to this many, and order this many.
  reorder_point  integer NOT NULL CHECK (reorder_point >= 0),
  reorder_qty    integer NOT NULL CHECK (reorder_qty > 0),
  active         boolean NOT NULL DEFAULT true,
  note           text    NOT NULL DEFAULT '' CHECK (length(note) <= 1000),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, sku),
  FOREIGN KEY (org_id, supplier_id) REFERENCES suppliers (org_id, supplier_id)
);
CREATE INDEX products_supplier_idx ON products (org_id, supplier_id);

CREATE TABLE stock_movements (
  org_id          text    NOT NULL,
  movement_id     bigint  GENERATED ALWAYS AS IDENTITY,
  product_id      integer NOT NULL,
  quantity_change integer NOT NULL CHECK (quantity_change <> 0 AND quantity_change BETWEEN -1000000 AND 1000000),
  reason          text    NOT NULL CHECK (reason IN ('receipt', 'sale', 'adjustment', 'count', 'return')),
  note            text    NOT NULL DEFAULT '' CHECK (length(note) <= 500),
  created_by      text    NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, movement_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);
CREATE INDEX stock_movements_product_idx ON stock_movements (org_id, product_id);

CREATE TABLE purchase_orders (
  org_id       text    NOT NULL,
  po_id        integer GENERATED ALWAYS AS IDENTITY,
  supplier_id  integer NOT NULL,
  status       text    NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted', 'approved', 'received', 'cancelled')),
  created_by   text    NOT NULL,
  approved_by  text,
  note         text    NOT NULL DEFAULT '' CHECK (length(note) <= 1000),
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, po_id),
  FOREIGN KEY (org_id, supplier_id) REFERENCES suppliers (org_id, supplier_id),
  CHECK (status NOT IN ('approved', 'received') OR approved_by IS NOT NULL)
);
CREATE INDEX purchase_orders_status_idx ON purchase_orders (org_id, status);

CREATE TABLE purchase_order_lines (
  org_id      text    NOT NULL,
  po_id       integer NOT NULL,
  line_no     integer NOT NULL CHECK (line_no BETWEEN 1 AND 100),
  product_id  integer NOT NULL,
  quantity    integer NOT NULL CHECK (quantity BETWEEN 1 AND 100000),
  unit_cost   numeric(12,2) NOT NULL CHECK (unit_cost >= 0),
  PRIMARY KEY (org_id, po_id, line_no),
  UNIQUE (org_id, po_id, product_id),
  FOREIGN KEY (org_id, po_id) REFERENCES purchase_orders (org_id, po_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

-- Reads everywhere; writes only where a tool needs them. No DELETE or TRUNCATE anywhere (TRUNCATE ignores row-level
-- security, so no role the Worker uses may hold it). Stock movements can only be added, never changed.
GRANT SELECT ON suppliers, products, stock_movements, purchase_orders, purchase_order_lines TO stockroom_connector;
GRANT INSERT ON suppliers, products, stock_movements, purchase_orders, purchase_order_lines TO stockroom_connector;
-- The only changes to existing rows: a purchase order's status and who approved it.
GRANT UPDATE (status, approved_by) ON purchase_orders TO stockroom_connector;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['suppliers', 'products', 'stock_movements', 'purchase_orders', 'purchase_order_lines'] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %s USING (org_id = current_setting(''app.tenant_id'', true)) WITH CHECK (org_id = current_setting(''app.tenant_id'', true))', t);
  END LOOP;
END
$$;
