#!/usr/bin/env bun
// Build one ESM bundle of the extension at dist/index.js (experiment, not used by pi yet).
// Run: bun scripts/build-bundle.mjs
//
// Every bare import (pi packages, typebox, node builtins) stays external: pi supplies them.
// Source files that build paths from import.meta.url (run-child.mjs, subagent-done.ts, runner.py, ...)
// get that URL rewritten to their own source location relative to the bundle, so those paths still
// point into src/ as long as src/ ships next to dist/.
import { readFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const outdir = join(root, "dist");

const keepSourceUrl = {
	name: "keep-source-import-meta-url",
	setup(build) {
		build.onLoad({ filter: /\/src\/.*\.(ts|mts|js|mjs)$/ }, async (args) => {
			const text = await readFile(args.path, "utf8");
			if (!text.includes("import.meta.url")) return undefined;
			const rel = relative(outdir, args.path).split("\\").join("/");
			const replaced = text.replaceAll("import.meta.url", `new URL(${JSON.stringify(rel)}, import.meta.url).href`);
			return { contents: replaced, loader: args.path.endsWith("ts") ? "ts" : "js" };
		});
	},
};

const result = await Bun.build({
	entrypoints: [join(root, "src/index.ts")],
	outdir,
	target: "node",
	format: "esm",
	packages: "external",
	sourcemap: "linked",
	minify: false,
	naming: "index.js",
	plugins: [keepSourceUrl],
});

if (!result.success) {
	for (const log of result.logs) console.error(log);
	process.exit(1);
}
for (const output of result.outputs) console.log(`${relative(root, output.path)} ${output.size} bytes`);
