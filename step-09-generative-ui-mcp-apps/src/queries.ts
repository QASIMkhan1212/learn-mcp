// The fixed questions the model may ask. The model picks a NAME from this list;
// it never writes SQL. Every query takes the company as $1, which comes from the
// verified sign-in (see identity.ts), and some take a row limit as $2.

export const QUESTION_NAMES = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "revenue_by_city",
  "average_order_value",
  "slowest_products",
  "customers_without_orders",
  "orders_by_weekday",
  "price_history",
] as const;
export type QuestionName = (typeof QUESTION_NAMES)[number];

export interface Question {
  title: string;
  description: string;
  /** true when the query uses $2 as a row limit */
  takesLimit: boolean;
  sql: string;
}

// revenue = quantity x the price on the day of the sale (order_items.unit_price)
const REVENUE = "sum(i.quantity * i.unit_price)";

export const QUESTIONS: Record<QuestionName, Question> = {
  monthly_revenue: {
    title: "Monthly revenue",
    description: "Revenue and number of orders for each month, oldest first.",
    takesLimit: false,
    sql: `SELECT to_char(o.ordered_at, 'YYYY-MM') AS month,
                 round(${REVENUE}, 2)::float8 AS revenue,
                 count(DISTINCT o.order_id)::int AS orders
            FROM orders o JOIN order_items i USING (org_id, order_id)
           WHERE o.org_id = $1
           GROUP BY 1 ORDER BY 1`,
  },
  top_products: {
    title: "Top products by revenue",
    description: "The products that earned the most, with units sold.",
    takesLimit: true,
    sql: `SELECT p.name AS product, c.name AS category,
                 sum(i.quantity)::int AS units,
                 round(${REVENUE}, 2)::float8 AS revenue
            FROM order_items i
            JOIN products p   USING (org_id, product_id)
            JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
           WHERE i.org_id = $1
           GROUP BY p.name, c.name
           ORDER BY revenue DESC, product LIMIT $2`,
  },
  best_customers: {
    title: "Best customers by revenue",
    description: "The customers who spent the most, with their city and number of orders.",
    takesLimit: true,
    sql: `SELECT c.name AS customer, c.city,
                 count(DISTINCT o.order_id)::int AS orders,
                 round(${REVENUE}, 2)::float8 AS revenue
            FROM customers c
            JOIN orders o ON o.org_id = c.org_id AND o.customer_id = c.customer_id
            JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
           WHERE c.org_id = $1
           GROUP BY c.name, c.city
           ORDER BY revenue DESC, customer LIMIT $2`,
  },
  revenue_by_category: {
    title: "Revenue by category",
    description: "Revenue for each product category.",
    takesLimit: false,
    sql: `SELECT c.name AS category, sum(i.quantity)::int AS units,
                 round(${REVENUE}, 2)::float8 AS revenue
            FROM order_items i
            JOIN products p   USING (org_id, product_id)
            JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
           WHERE i.org_id = $1
           GROUP BY c.name ORDER BY revenue DESC, category`,
  },
  revenue_by_city: {
    title: "Revenue by customer city",
    description: "Revenue for each city where customers are based.",
    takesLimit: false,
    sql: `SELECT c.city, round(${REVENUE}, 2)::float8 AS revenue
            FROM customers c
            JOIN orders o ON o.org_id = c.org_id AND o.customer_id = c.customer_id
            JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
           WHERE c.org_id = $1
           GROUP BY c.city ORDER BY revenue DESC, city`,
  },
  average_order_value: {
    title: "Average order value",
    description: "Number of orders, total revenue and the average value of one order.",
    takesLimit: false,
    sql: `SELECT count(*)::int AS orders,
                 round(sum(t.total), 2)::float8 AS revenue,
                 round(avg(t.total), 2)::float8 AS average_order_value
            FROM (SELECT o.order_id, ${REVENUE} AS total
                    FROM orders o JOIN order_items i USING (org_id, order_id)
                   WHERE o.org_id = $1 GROUP BY o.order_id) t`,
  },
  slowest_products: {
    title: "Slowest-selling products",
    description: "The products with the fewest units sold (products never sold show 0).",
    takesLimit: true,
    sql: `SELECT p.name AS product, coalesce(sum(i.quantity), 0)::int AS units
            FROM products p
            LEFT JOIN order_items i ON i.org_id = p.org_id AND i.product_id = p.product_id
           WHERE p.org_id = $1
           GROUP BY p.name ORDER BY units, product LIMIT $2`,
  },
  customers_without_orders: {
    title: "Customers without orders",
    description: "Customers on file who have never placed an order.",
    takesLimit: true,
    sql: `SELECT c.name AS customer, c.city, c.email
            FROM customers c
           WHERE c.org_id = $1
             AND NOT EXISTS (SELECT 1 FROM orders o
                              WHERE o.org_id = c.org_id AND o.customer_id = c.customer_id)
           ORDER BY c.name LIMIT $2`,
  },
  orders_by_weekday: {
    title: "Orders by weekday",
    description: "How many orders were placed on each day of the week.",
    takesLimit: false,
    sql: `SELECT to_char(o.ordered_at, 'Dy') AS weekday,
                 count(*)::int AS orders
            FROM orders o
           WHERE o.org_id = $1
           GROUP BY weekday, extract(isodow FROM o.ordered_at)
           ORDER BY extract(isodow FROM o.ordered_at)`,
  },
  price_history: {
    title: "Products whose price changed",
    description: "Products sold at more than one price, with the lowest, highest and current list price.",
    takesLimit: true,
    sql: `SELECT p.name AS product,
                 min(i.unit_price)::float8 AS lowest_price_sold,
                 max(i.unit_price)::float8 AS highest_price_sold,
                 p.list_price::float8 AS current_list_price
            FROM products p
            JOIN order_items i ON i.org_id = p.org_id AND i.product_id = p.product_id
           WHERE p.org_id = $1
           GROUP BY p.name, p.list_price
          HAVING min(i.unit_price) <> max(i.unit_price)
           ORDER BY product LIMIT $2`,
  },
};

// ---- The same questions asked of the old flat sheet (staging.sales_1nf) -------
// Only the four questions where the flat design gives a different or risky answer.
export const FLAT_QUESTION_NAMES = ["monthly_revenue", "top_products", "best_customers", "revenue_by_city"] as const;
export type FlatQuestionName = (typeof FLAT_QUESTION_NAMES)[number];

const FLAT_REVENUE = "sum(f.quantity * f.unit_price)";
export const FLAT_QUESTIONS: Record<FlatQuestionName, string> = {
  monthly_revenue: `SELECT to_char(f.order_date, 'YYYY-MM') AS month,
                           round(${FLAT_REVENUE}, 2)::float8 AS revenue,
                           count(DISTINCT f.order_id)::int AS orders
                      FROM staging.sales_1nf f WHERE f.org_id = $1 GROUP BY 1 ORDER BY 1`,
  top_products: `SELECT f.product_name AS product, f.category AS category,
                        sum(f.quantity)::int AS units,
                        round(${FLAT_REVENUE}, 2)::float8 AS revenue
                   FROM staging.sales_1nf f WHERE f.org_id = $1
                  GROUP BY f.product_name, f.category
                  ORDER BY revenue DESC, product LIMIT $2`,
  best_customers: `SELECT f.customer_name AS customer, f.customer_city AS city,
                          count(DISTINCT f.order_id)::int AS orders,
                          round(${FLAT_REVENUE}, 2)::float8 AS revenue
                     FROM staging.sales_1nf f WHERE f.org_id = $1
                    GROUP BY f.customer_name, f.customer_city
                    ORDER BY revenue DESC, customer LIMIT $2`,
  revenue_by_city: `SELECT f.customer_city AS city, round(${FLAT_REVENUE}, 2)::float8 AS revenue
                      FROM staging.sales_1nf f WHERE f.org_id = $1
                     GROUP BY f.customer_city ORDER BY revenue DESC, city`,
};

// ---- Anomalies the flat design allows (all scoped by $1 = company) -------------
export const ANOMALY_QUERIES = {
  // Update anomaly: the same customer is stored with different cities.
  customersWithSeveralCities: `SELECT customer_name AS customer, array_agg(DISTINCT customer_city ORDER BY customer_city) AS cities
                                 FROM staging.flat_sales WHERE org_id = $1
                                GROUP BY customer_name, customer_email
                               HAVING count(DISTINCT customer_city) > 1`,
  // Update anomaly: the same product is stored with different prices.
  productsWithSeveralPrices: `SELECT product_name AS product, array_agg(DISTINCT unit_price::numeric ORDER BY unit_price::numeric)::float8[] AS prices
                                FROM staging.sales_1nf WHERE org_id = $1
                               GROUP BY product_name HAVING count(DISTINCT unit_price) > 1`,
  // 1NF violation: several products crammed into one cell.
  rowsWithSeveralProductsInOneCell: `SELECT count(*)::int AS n FROM staging.flat_sales WHERE org_id = $1 AND product_name LIKE '%;%'`,
  // Insert anomaly: a customer with no orders has no row in the sheet at all.
  customersMissingFromSheet: `SELECT c.name AS customer FROM customers c
                               WHERE c.org_id = $1
                                 AND NOT EXISTS (SELECT 1 FROM staging.flat_sales f
                                                  WHERE f.org_id = c.org_id AND f.customer_email = c.email)`,
  // Delete anomaly: customers known only through a single sheet row.
  customersKnownFromOneRow: `SELECT customer_name AS customer FROM staging.flat_sales
                              WHERE org_id = $1 GROUP BY customer_name, customer_email HAVING count(*) = 1`,
} as const;

// ---- Structure only (no business data, so no company filter) -------------------------
// $1 = the list of table names to describe.
export const SCHEMA_QUERIES = {
  columns: `SELECT table_name, column_name, data_type, is_nullable
              FROM information_schema.columns
             WHERE (table_schema = 'public' OR table_schema = 'staging') AND table_name = ANY($1::text[])
             ORDER BY table_name, ordinal_position`,
  constraints: `SELECT regexp_replace(c.conrelid::regclass::text, '^staging\\.', '') AS table_name,
                       c.contype::text AS kind, pg_get_constraintdef(c.oid) AS definition
                  FROM pg_constraint c
                 WHERE c.contype IN ('p', 'f', 'u', 'c')
                   AND c.connamespace IN ('public'::regnamespace, 'staging'::regnamespace)
                   AND regexp_replace(c.conrelid::regclass::text, '^staging\\.', '') = ANY($1::text[])
                 ORDER BY 1, c.contype, c.conname`,
} as const;
