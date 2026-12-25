#!/usr/bin/env bun
// WARNING: the bundle rewrites import.meta.url to each file's source path, so dist/index.js works only with src/ shipped next to dist/.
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

const result = await globalThis.Bun.build({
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
