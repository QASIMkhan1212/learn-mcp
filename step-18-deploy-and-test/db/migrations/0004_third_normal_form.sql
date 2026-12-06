-- Migration 0004: Third normal form (3NF), the design the server uses.
--
-- The rule: no column may depend on another NON-key column.
-- Still broken in 2NF:
--   * customer_name and customer_city depend on customer_email, not on the order.
--   * category depends on product_name, and so does the product's price.
-- The fix: one table per kind of thing: customers, categories, products, orders,
-- order_items. Every row carries org_id (the company from step 4), and the company
-- is part of every key and every foreign key, so a row can never point at another
-- company's row. (Row-level security, which enforces this in the database, is step 6.)

CREATE TABLE categories (
  org_id       text    NOT NULL,
  category_id  integer NOT NULL,
  name         text    NOT NULL CHECK (btrim(name) <> ''),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE customers (
  org_id       text    NOT NULL,
  customer_id  integer NOT NULL,
  name         text    NOT NULL CHECK (btrim(name) <> ''),
  email        text    NOT NULL CHECK (position('@' in email) > 1),
  city         text    NOT NULL,
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE products (
  org_id       text          NOT NULL,
  product_id   integer       NOT NULL,
  category_id  integer       NOT NULL,
  name         text          NOT NULL CHECK (btrim(name) <> ''),
  list_price   numeric(10,2) NOT NULL CHECK (list_price >= 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id)
);

CREATE TABLE orders (
  org_id       text    NOT NULL,
  order_id     integer NOT NULL,
  customer_id  integer NOT NULL,
  ordered_at   date    NOT NULL,
  PRIMARY KEY (org_id, order_id),
  FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)
);

CREATE TABLE order_items (
  org_id      text          NOT NULL,
  order_id    integer       NOT NULL,
  line_no     integer       NOT NULL,
  product_id  integer       NOT NULL,
  quantity    integer       NOT NULL CHECK (quantity > 0),
  -- A COPY of the price on the day of the sale, on purpose. products.list_price
  -- changes over time, but an old order must keep the price the customer paid.
  unit_price  numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, line_no),
  FOREIGN KEY (org_id, order_id)   REFERENCES orders   (org_id, order_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

CREATE INDEX order_items_product_idx ON order_items (org_id, product_id);
CREATE INDEX orders_customer_idx     ON orders (org_id, customer_id);
CREATE INDEX orders_date_idx         ON orders (org_id, ordered_at);

-- Move the data. Ids are numbered per company, in a stable order.
INSERT INTO categories (org_id, category_id, name)
SELECT org_id, row_number() OVER (PARTITION BY org_id ORDER BY category), category
FROM (SELECT DISTINCT org_id, category FROM staging.order_lines_2nf) c;

-- The sheet gave one customer two different cities (an update anomaly). The most
-- recent order wins, because that is the customer's latest known address.
INSERT INTO customers (org_id, customer_id, name, email, city)
SELECT org_id, row_number() OVER (PARTITION BY org_id ORDER BY customer_email),
       customer_name, customer_email, customer_city
FROM (
  SELECT DISTINCT ON (org_id, customer_email)
         org_id, customer_email, customer_name, customer_city
  FROM staging.orders_2nf
  ORDER BY org_id, customer_email, order_date DESC, order_id DESC
) latest;

-- A product's price changed during the year. The newest sale sets list_price.
INSERT INTO products (org_id, product_id, category_id, name, list_price)
SELECT p.org_id, row_number() OVER (PARTITION BY p.org_id ORDER BY p.product_name),
       c.category_id, p.product_name, p.unit_price
FROM (
  SELECT DISTINCT ON (l.org_id, l.product_name)
         l.org_id, l.product_name, l.category, l.unit_price
  FROM staging.order_lines_2nf l
  JOIN staging.orders_2nf o USING (org_id, order_id)
  ORDER BY l.org_id, l.product_name, o.order_date DESC, l.order_id DESC
) p
JOIN categories c ON c.org_id = p.org_id AND c.name = p.category;

INSERT INTO orders (org_id, order_id, customer_id, ordered_at)
SELECT o.org_id, o.order_id, c.customer_id, o.order_date
FROM staging.orders_2nf o
JOIN customers c ON c.org_id = o.org_id AND c.email = o.customer_email;

INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
SELECT l.org_id, l.order_id, l.line_no, p.product_id, l.quantity, l.unit_price
FROM staging.order_lines_2nf l
JOIN products p ON p.org_id = l.org_id AND p.name = l.product_name;

-- The insert anomaly, fixed: a customer who has not ordered yet cannot exist in
-- the spreadsheet (there is no row to put them on), but can exist here.
INSERT INTO customers (org_id, customer_id, name, email, city)
SELECT 'org_demo', COALESCE(max(customer_id), 0) + 1, 'Sukkur Stationers', 'fahad@sukkurstationers.example', 'Sukkur'
FROM customers WHERE org_id = 'org_demo';
