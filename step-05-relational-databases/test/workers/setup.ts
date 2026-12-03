import { vi } from "vitest";

// Replace the real Neon connection with the recording stub, for every Worker test.
vi.mock("../../src/db", async () => {
  const { stubSql } = await import("./stub-sql");
  return { neonSql: () => stubSql };
});
