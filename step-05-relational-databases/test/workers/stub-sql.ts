// A stand-in for Neon, so the Worker tests need no real database. It records every
// query the tools run, so tests can check WHICH company each query was scoped to.
// (SQL correctness is tested separately, on a real Postgres, in test/sql.)
import type { Row, Sql } from "../../src/db";

export interface RecordedCall {
  text: string;
  params: readonly unknown[];
}

export const calls: RecordedCall[] = [];
export let failNext = false;
export const setFailNext = (value: boolean) => {
  failNext = value;
};

/** Canned answers, picked by looking at the SQL text. */
function answer(text: string): Row[] {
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

export const stubSql: Sql = async (text, params = []) => {
  calls.push({ text, params });
  if (failNext) {
    failNext = false;
    throw new Error("connection to ep-secret-host.neon.tech refused (password=hunter2)");
  }
  return answer(text);
};
