import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * Runtime boundaries, checked statically from the import graph.
 *
 * - Standalone Netlify functions run outside Next.js. Nothing they reach may import `server-only`
 *   (whose default export throws outside a React Server Components build), Next.js or React.
 * - Client components are bundled for the browser. Nothing they reach may import `server-only`,
 *   the database, a Node built-in or a privileged (key custody, RPC credential) module.
 * - Runtime-neutral `*-core` modules hold the shared policy; they are what makes the first two
 *   rules satisfiable without deleting `server-only` from the privileged adapters.
 *
 * This is the failure `server-only` would produce in a real bundle, found without a deploy.
 */

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = resolve(here, "../..");
const repoRoot = resolve(webRoot, "../..");
const sourceRoot = join(webRoot, "src");
const netlifyRoot = join(repoRoot, "netlify", "functions");

const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".js", ".mjs"];

function listFiles(directory: string, accept: (path: string) => boolean): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) {
      if (entry === "node_modules" || entry === ".next") continue;
      found.push(...listFiles(path, accept));
    } else if (accept(path)) {
      found.push(path);
    }
  }
  return found;
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

/** Module specifiers that survive compilation: type-only imports and exports are erased. */
function runtimeSpecifiers(source: string): string[] {
  const code = stripComments(source);
  const specifiers = new Set<string>();

  const statement = /(?:^|[\n;])\s*(import|export)\s+(type\s+)?([^;'"]*?)\s*from\s*["']([^"']+)["']/g;
  for (const match of code.matchAll(statement)) {
    const [, , typeOnly, clause, specifier] = match;
    if (typeOnly) continue;
    const named = /^\s*\{([\s\S]*)\}\s*$/.exec(clause ?? "");
    if (named) {
      const entries = named[1]!.split(",").map((entry) => entry.trim()).filter(Boolean);
      if (entries.length > 0 && entries.every((entry) => /^type\s/.test(entry))) continue;
    }
    specifiers.add(specifier!);
  }
  for (const match of code.matchAll(/(?:^|[\n;])\s*import\s*["']([^"']+)["']/g)) specifiers.add(match[1]!);
  for (const match of code.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)) specifiers.add(match[1]!);
  return [...specifiers];
}

function resolveRelative(from: string, specifier: string): string | null {
  const base = resolve(dirname(from), specifier);
  const candidates = [
    base,
    ...SOURCE_EXTENSIONS.map((extension) => `${base}${extension}`),
    ...SOURCE_EXTENSIONS.map((extension) => join(base, `index${extension}`))
  ];
  return candidates.find((candidate) => existsSync(candidate) && statSync(candidate).isFile()) ?? null;
}

type Reach = { files: Set<string>; bare: Set<string>; unresolved: string[] };

function reachFrom(root: string): Reach {
  const files = new Set<string>();
  const bare = new Set<string>();
  const unresolved: string[] = [];
  const queue = [root];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (files.has(file)) continue;
    files.add(file);
    if (!/\.(m?ts|tsx|m?js)$/.test(file)) continue;
    for (const specifier of runtimeSpecifiers(readFileSync(file, "utf8"))) {
      if (specifier.startsWith(".")) {
        const target = resolveRelative(file, specifier);
        if (target === null) {
          if (!/\.(json|css|svg|png)$/.test(specifier)) unresolved.push(`${relative(repoRoot, file)} -> ${specifier}`);
        } else {
          queue.push(target);
        }
      } else {
        bare.add(specifier);
      }
    }
  }
  return { files, bare, unresolved };
}

const display = (file: string) => relative(repoRoot, file);
const NODE_BUILTINS = new Set(builtinModules.filter((name) => !name.startsWith("_")));
const isNodeBuiltin = (specifier: string) =>
  specifier.startsWith("node:") || NODE_BUILTINS.has(specifier.split("/")[0]!);
const isNextOrReact = (specifier: string) =>
  specifier === "next" || specifier.startsWith("next/") || specifier === "react" ||
  specifier.startsWith("react/") || specifier === "react-dom" || specifier.startsWith("react-dom/");
const hasServerOnlyMarker = (file: string) =>
  /(?:^|\n)\s*import\s*["']server-only["']/.test(stripComments(readFileSync(file, "utf8")));

/** The names of the packages under `packages/`, which only the workspace can resolve. */
const workspacePackages = new Set(
  readdirSync(join(repoRoot, "packages"))
    .map((directory) => join(repoRoot, "packages", directory, "package.json"))
    .filter((manifest) => existsSync(manifest))
    .map((manifest) => (JSON.parse(readFileSync(manifest, "utf8")) as { name: string }).name)
);

function nearestTsconfigDirectory(file: string): string {
  for (let directory = dirname(file); ; directory = dirname(directory)) {
    if (existsSync(join(directory, "tsconfig.json"))) return directory;
    if (directory === dirname(directory)) throw new Error(`No tsconfig.json above ${display(file)}`);
  }
}

/** `compilerOptions.paths` of the tsconfig esbuild applies to `file` (comments are allowed in tsconfig). */
function nearestTsconfigPaths(file: string): Record<string, string[]> {
  const { config, error } = ts.readConfigFile(join(nearestTsconfigDirectory(file), "tsconfig.json"), ts.sys.readFile);
  if (error) throw new Error(ts.flattenDiagnosticMessageText(error.messageText, "\n"));
  return (config as { compilerOptions?: { paths?: Record<string, string[]> } }).compilerOptions?.paths ?? {};
}

const netlifyFunctions = listFiles(netlifyRoot, (path) => /\.mts$/.test(path)).sort();
const clientModules = listFiles(sourceRoot, (path) => /\.(ts|tsx)$/.test(path) && !/\.test\./.test(path))
  .filter((path) => /^\s*["']use client["']/.test(stripComments(readFileSync(path, "utf8"))))
  .sort();
const coreModules = listFiles(join(sourceRoot, "server"), (path) => /-core\.ts$/.test(path)).sort();
const serverModules = listFiles(sourceRoot, (path) => /\.(ts|tsx)$/.test(path) && !/\.test\./.test(path))
  .filter(hasServerOnlyMarker)
  .sort();

describe("standalone Netlify functions", () => {
  it("are found", () => {
    expect(netlifyFunctions.map((file) => file.split("/").pop())).toEqual(
      expect.arrayContaining(["process-solana-webhooks.mts", "reconcile-sponsored-operations.mts"])
    );
  });

  it.each(netlifyFunctions.map((file) => [display(file), file] as const))(
    "%s reaches no server-only, Next.js or React module",
    (_name, file) => {
      const reach = reachFrom(file);
      expect(reach.unresolved).toEqual([]);
      expect([...reach.bare].filter((specifier) => specifier === "server-only" || isNextOrReact(specifier))).toEqual([]);
      expect([...reach.files].filter(hasServerOnlyMarker).map(display)).toEqual([]);
    }
  );

  it("reach the shared runtime-neutral policy rather than a copy of it", () => {
    const reach = reachFrom(join(netlifyRoot, "reconcile-sponsored-operations.mts"));
    const reached = [...reach.files].map((file) => relative(sourceRoot, file));
    expect(reached).toEqual(expect.arrayContaining([
      join("server", "gas-tank-cash-out-core.ts"),
      join("server", "solana", "rpc-core.ts")
    ]));
    // The traversal is real: it follows more than the function's own imports.
    expect(reach.files.size).toBeGreaterThan(8);
  });

  /**
   * Netlify bundles a function with esbuild, which inlines relative imports but leaves a bare
   * package name for Node to load from `node_modules` at run time. A workspace package is not
   * installed there (and its entry is TypeScript source), so a function that reached one by name
   * died at start-up with ERR_MODULE_NOT_FOUND for "@paylore/database". esbuild inlines a bare
   * name only when the nearest tsconfig of the importing file maps it to source, which is also
   * what `next build` and the type checker read.
   */
  it.each(netlifyFunctions.map((file) => [display(file), file] as const))(
    "%s reaches every workspace package through a tsconfig path to its source",
    (_name, file) => {
      const reach = reachFrom(file);
      const unmapped: string[] = [];
      for (const reached of reach.files) {
        if (!/\.(m?ts|tsx)$/.test(reached)) continue;
        for (const specifier of runtimeSpecifiers(readFileSync(reached, "utf8"))) {
          if (!workspacePackages.has(specifier)) continue;
          const target = nearestTsconfigPaths(reached)[specifier]?.[0];
          if (!target || !existsSync(resolve(nearestTsconfigDirectory(reached), target))) {
            unmapped.push(`${display(reached)} -> ${specifier}`);
          }
        }
      }
      expect(unmapped).toEqual([]);
    }
  );

  it("find the database package by a path, so the check above is not vacuous", () => {
    const reachesDatabaseByName = netlifyFunctions.some((file) =>
      [...reachFrom(file).files].some((reached) =>
        /\.(m?ts|tsx)$/.test(reached) &&
        runtimeSpecifiers(readFileSync(reached, "utf8")).includes("@paylore/database")
      )
    );
    expect(workspacePackages.has("@paylore/database")).toBe(true);
    expect(reachesDatabaseByName).toBe(true);
  });
});

describe("runtime-neutral core modules", () => {
  it("include the entitlement, Archive budget and cash-out cores", () => {
    expect(coreModules.map((file) => file.split("/").pop())).toEqual(expect.arrayContaining([
      "workspace-entitlement-core.ts",
      "archive-sponsor-budget-core.ts",
      "gas-tank-cash-out-core.ts",
      "gas-tank-proof-rent-core.ts"
    ]));
  });

  it.each(coreModules.map((file) => [display(file), file] as const))(
    "%s imports no server-only, Next.js, React or browser-only module and touches no browser global",
    (_name, file) => {
      const reach = reachFrom(file);
      expect([...reach.bare].filter((specifier) => specifier === "server-only" || isNextOrReact(specifier))).toEqual([]);
      expect([...reach.files].filter(hasServerOnlyMarker).map(display)).toEqual([]);
      expect(stripComments(readFileSync(file, "utf8"))).not.toMatch(/\b(?:window|document|localStorage|sessionStorage)\b\s*[.[]/);
    }
  );
});

describe("client components", () => {
  it("are found", () => {
    expect(clientModules.length).toBeGreaterThan(10);
    expect(serverModules.length).toBeGreaterThan(10);
  });

  it.each(clientModules.map((file) => [display(file), file] as const))(
    "%s reaches no server-only, database, Node built-in or privileged module",
    (_name, file) => {
      const reach = reachFrom(file);
      expect(reach.unresolved).toEqual([]);
      const forbidden = [...reach.bare].filter((specifier) =>
        specifier === "server-only" ||
        specifier === "@paylore/database" ||
        specifier === "postgres" ||
        specifier === "drizzle-orm" ||
        specifier.startsWith("drizzle-orm/") ||
        isNodeBuiltin(specifier)
      );
      expect(forbidden).toEqual([]);
      expect([...reach.files].filter(hasServerOnlyMarker).map(display)).toEqual([]);
      // The database package and the Netlify functions are never part of a browser bundle.
      expect([...reach.files].filter((reached) =>
        reached.startsWith(join(repoRoot, "packages", "database")) ||
        reached.startsWith(netlifyRoot)
      ).map(display)).toEqual([]);
    }
  );
});

describe("privileged modules", () => {
  it("keep the server-only marker on every adapter that holds credentials or key custody", () => {
    // The adapters stay marked; the shared policy lives in the *-core modules instead.
    const expectedMarked = [
      "server/gas-tank-sponsorship.ts",
      "server/gas-tank.ts",
      "server/sponsored-contributor-relay.ts",
      "server/workspace-entitlement.ts",
      "server/archive-sponsor-budget.ts",
      "server/solana/rpc.ts",
      "server/db.ts"
    ];
    const marked = new Set(serverModules.map((file) => relative(sourceRoot, file)));
    expect(expectedMarked.filter((file) => !marked.has(file))).toEqual([]);
  });

  it("are never imported by a runtime-neutral core module", () => {
    for (const core of coreModules) {
      const reach = reachFrom(core);
      expect([...reach.files].filter((file) => serverModules.includes(file)).map(display), display(core)).toEqual([]);
    }
  });
});
