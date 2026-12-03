// A stand-in for Neon, so the Worker tests need no real database. It records every
// query the tools run, so tests can check WHICH company each query was scoped to.
// (SQL correctness is tested separately, on a real Postgres, in test/sql.)
import type { Row, Sql } from "../../src/db";

export interface RecordedCall {
  text: string;
  params: readonly unknown[];
}

/** Business queries only (what the tools ran inside the transaction). */
export const calls: RecordedCall[] = [];
/** Everything, in order, including BEGIN, set_config and COMMIT. */
export const wire: RecordedCall[] = [];
export let failNext = false;
export const setFailNext = (value: boolean) => {
  failNext = value;
};

/** Five orders, newest first: enough to test paging with a limit of 2. */
const ORDERS: Row[] = [5, 4, 3, 2, 1].map((n) => ({ order_id: n, ordered_at: `2026-11-0${n}`, customer_id: 1, customer: "Ada", city: "Karachi", lines: 1, units: 2, total: 20 }));

/** Canned answers, picked by looking at the SQL text. */
function answer(text: string, params: readonly unknown[]): Row[] {
  if (text.includes("FROM orders o") && text.includes("LIMIT $7")) return ORDERS.slice(0, Number(params[6]));
  if (text.includes("FROM customers WHERE customer_id")) return [{ customer_id: 1 }];
  if (text.includes("FROM products WHERE product_id")) return [{ product_id: 1 }, { product_id: 2 }];
  if (text.includes("INSERT INTO orders")) return [{ order_id: 7 }];
  if (text.includes("FROM orders o JOIN customers c")) return [{ order_id: 7, ordered_at: "2026-12-01", customer_id: 1, customer: "Ada", city: "Karachi" }];
  if (text.includes("FROM order_items i JOIN products p")) {
    return [{ line_no: 1, product_id: 1, product: "Rice", quantity: 2, unit_price: 10, line_total: 20 }];
  }
  if (text.includes("AS revenue") && text.includes("LIMIT $3")) return [{ id: 1, label: "Rice", orders: 2, units: 4, revenue: 40 }];
  if (text.includes("information_schema.columns")) {
    return [{ table_name: "customers", column_name: "customer_id", data_type: "integer", is_nullable: "NO" }];
  }
  if (text.includes("pg_constraint")) {
    return [{ table_name: "customers", kind: "p", definition: "PRIMARY KEY (org_id, customer_id)" }];
  }
  if (text.includes("staging.sales_1nf") && text.includes("to_char")) {
    return [{ month: "2026-01", revenue: 100, orders: 2 }];
  }
  if (text.includes("to_char")) return [{ month: "2026-01", revenue: 90, orders: 2 }];
  if (text.includes("count(*)::int AS n")) return [{ n: 3 }];
  return [];
}

const CONTROL = /^(BEGIN|COMMIT|ROLLBACK)|set_config/;

export const stubSql: Sql = async (text, params = []) => {
  wire.push({ text, params });
  if (CONTROL.test(text)) return [];
  calls.push({ text, params });
  if (failNext) {
    failNext = false;
    throw Object.assign(new Error("connection to ep-secret-host.neon.tech refused (password=hunter2)"), { code: "08006" });
  }
  return answer(text, params);
};
