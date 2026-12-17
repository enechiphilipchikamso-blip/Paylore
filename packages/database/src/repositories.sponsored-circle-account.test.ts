import { describe, expect, it, vi } from "vitest";
import type { Database } from "./client";
import { findSponsoredCircleAccountCreation } from "./repositories";

/** A database whose one select resolves to the given rows, whatever the filters were. */
function databaseReturning(rows: Array<{ status: string }>) {
  const builder: Record<string, any> = {};
  for (const method of ["from", "where", "orderBy", "limit"]) {
    builder[method] = vi.fn(() => builder);
  }
  builder.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
    Promise.resolve(rows).then(resolve, reject);
  return { db: { select: vi.fn(() => builder) } as unknown as Database, builder };
}

describe("findSponsoredCircleAccountCreation", () => {
  it("says none when the Gas Tank never paid to create this wallet's Circle-USDC account", async () => {
    const { db } = databaseReturning([]);
    await expect(findSponsoredCircleAccountCreation(db, "workspace-a", "wallet-a")).resolves.toBe("none");
  });

  it("says paid when a sponsored cash-out that created it finalized", async () => {
    const { db } = databaseReturning([{ status: "finalized" }]);
    await expect(findSponsoredCircleAccountCreation(db, "workspace-a", "wallet-a")).resolves.toBe("paid");
  });

  it("says in flight while a sponsored transaction that creates it is signed and not final, so it must be waited for", async () => {
    const { db } = databaseReturning([{ status: "prepared" }]);
    await expect(findSponsoredCircleAccountCreation(db, "workspace-a", "wallet-a")).resolves.toBe("in_flight");
  });

  it("asks for one row, the in-flight one first, so a finalized history cannot hide an operation that may still land", async () => {
    const { db, builder } = databaseReturning([{ status: "prepared" }]);
    await findSponsoredCircleAccountCreation(db, "workspace-a", "wallet-a");
    expect(builder.orderBy).toHaveBeenCalledTimes(1);
    expect(builder.limit).toHaveBeenCalledWith(1);
  });
});
