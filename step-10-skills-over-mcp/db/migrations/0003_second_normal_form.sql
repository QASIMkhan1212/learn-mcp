-- Migration 0003: Second normal form (2NF).
--
-- The rule: no column may depend on only PART of a composite key.
-- The key of staging.sales_1nf is (org_id, order_id, line_no). The order date and
-- all customer columns depend on (org_id, order_id) alone, so they do not belong
-- on every line. The fix: split into one row per order and one row per order line.
CREATE TABLE staging.orders_2nf (
  org_id          text    NOT NULL,
  order_id        integer NOT NULL,
  order_date      date    NOT NULL,
  customer_name   text    NOT NULL,
  customer_email  text    NOT NULL,
  customer_city   text    NOT NULL,
  PRIMARY KEY (org_id, order_id)
);

CREATE TABLE staging.order_lines_2nf (
  org_id        text          NOT NULL,
  order_id      integer       NOT NULL,
  line_no       integer       NOT NULL,
  product_name  text          NOT NULL,
  category      text          NOT NULL,
  unit_price    numeric(10,2) NOT NULL,
  quantity      integer       NOT NULL,
  PRIMARY KEY (org_id, order_id, line_no),
  FOREIGN KEY (org_id, order_id) REFERENCES staging.orders_2nf (org_id, order_id)
);

INSERT INTO staging.orders_2nf
SELECT DISTINCT ON (org_id, order_id)
       org_id, order_id, order_date, customer_name, customer_email, customer_city
FROM staging.sales_1nf
ORDER BY org_id, order_id, line_no;

INSERT INTO staging.order_lines_2nf
SELECT org_id, order_id, line_no, product_name, category, unit_price, quantity
FROM staging.sales_1nf;
