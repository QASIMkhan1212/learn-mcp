-- Migration 0002: First normal form (1NF).
--
-- The rule: every cell holds ONE value, and every row is identified by a key.
-- Broken by: staging.flat_sales.product_name, category, unit_price and quantity,
-- where some cells hold several values ("Basmati Rice 5kg; Sunflower Oil 1L").
-- The fix: one row per order line, with real number types and a key of
-- (org_id, order_id, line_no).
CREATE TABLE staging.sales_1nf (
  org_id          text          NOT NULL,
  order_id        integer       NOT NULL,
  line_no         integer       NOT NULL,
  order_date      date          NOT NULL,
  customer_name   text          NOT NULL,
  customer_email  text          NOT NULL,
  customer_city   text          NOT NULL,
  product_name    text          NOT NULL,
  category        text          NOT NULL,
  unit_price      numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  quantity        integer       NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_id, line_no)
);

-- string_to_array splits "A; B" into {A, " B"}. unnest(...) with several arrays
-- walks them in step, so the 1st product pairs with the 1st price and quantity.
INSERT INTO staging.sales_1nf
SELECT f.org_id,
       f.order_id,
       row_number() OVER (PARTITION BY f.org_id, f.order_id ORDER BY f.row_id, s.pos),
       f.order_date,
       f.customer_name,
       f.customer_email,
       f.customer_city,
       btrim(s.product_name),
       btrim(s.category),
       btrim(s.unit_price)::numeric,
       btrim(s.quantity)::integer
FROM staging.flat_sales f
CROSS JOIN LATERAL unnest(
  string_to_array(f.product_name, ';'),
  string_to_array(f.category, ';'),
  string_to_array(f.unit_price, ';'),
  string_to_array(f.quantity, ';')
) WITH ORDINALITY AS s(product_name, category, unit_price, quantity, pos);
