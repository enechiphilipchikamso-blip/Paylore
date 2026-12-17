import "server-only";

// The budget logic is runtime-neutral and lives in `archive-sponsor-budget-core.ts` so standalone
// Netlify functions run the very same code with their own RPC reader. This Next.js entry point
// keeps the `server-only` marker for app code and re-exports the core unchanged.
export * from "./archive-sponsor-budget-core";
