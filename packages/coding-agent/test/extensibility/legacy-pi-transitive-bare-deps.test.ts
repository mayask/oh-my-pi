import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	__rewriteExtensionBareRequiresForTests,
	loadLegacyPiModule,
} from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

// Reproduces the ajv hoisting / transitive bare dependency bug (issue from
// pi-mcp-bridge install). When a plugin's entry imports a bare dependency
// (e.g. `@modelcontextprotocol/sdk/client/index.js`), and that dependency's
// transitive graph contains CJS `require("ajv")` calls, the omp compiled
// binary cannot resolve those bare `require()` specifiers because:
//
//  1. `rewriteExtensionBareImports` only rewrote ESM `import`/`from` patterns,
//     not CJS `require()` calls.
//  2. `collectExtensionModules` stopped following bare deps after the first
//     level (`nextFollowsBareDependencies = false`), so transitive dep files
//     that use `require()` were never in the onLoad graph and never got their
//     bare specifiers rewritten to absolute paths.
//
// The fix extends the rewrite to also handle `require()` and makes
// `collectExtensionModules` follow transitive bare deps (with a size limit).
// These tests pin that contract.

const tempRoots: string[] = [];

afterAll(async () => {
	for (const dir of tempRoots) {
		await removeWithRetries(dir);
	}
});

/**
 * Build a temp package tree that mimics the MCP SDK → ajv-formats → ajv
 * transitive dependency chain:
 *
 *   plugin/src/index.ts
 *     └─ import { Client } from "mcp-fake-sdk/client"        (bare ESM)
 *        └─ node_modules/mcp-fake-sdk/dist/esm/client/index.js
 *             └─ import { validate } from "./validator.js"   (relative ESM)
 *                └─ node_modules/mcp-fake-sdk/dist/esm/client/validator.js
 *                     └─ import { validate } from "ajv-formats" (bare ESM)
 *                        └─ node_modules/ajv-formats/dist/index.js
 *                             └─ const { limit } = require("./limit.js")  (relative CJS)
 *                                └─ node_modules/ajv-formats/dist/limit.js
 *                                     └─ const ajv = require("ajv")      (bare CJS)
 *                                        └─ node_modules/ajv/dist/ajv.js
 */
async function buildTransitiveBareDepTree(): Promise<string> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-transitive-bare-"));
	tempRoots.push(root);

	const nm = path.join(root, "node_modules");

	// --- plugin package ---
	const pluginDir = path.join(nm, "test-plugin");
	await fs.mkdir(path.join(pluginDir, "src"), { recursive: true });
	await Bun.write(
		path.join(pluginDir, "package.json"),
		JSON.stringify({ name: "test-plugin", version: "1.0.0", type: "module" }, null, 2),
	);
	await Bun.write(
		path.join(pluginDir, "src", "index.ts"),
		[
			'import { Client } from "mcp-fake-sdk/client";',
			"export const clientName = Client.name;",
			"export default function (pi) { void pi; }",
		].join("\n"),
	);

	// --- mcp-fake-sdk (ESM, exports map, relative internal imports) ---
	const sdkDir = path.join(nm, "mcp-fake-sdk");
	await fs.mkdir(path.join(sdkDir, "dist", "esm", "client"), { recursive: true });
	await Bun.write(
		path.join(sdkDir, "package.json"),
		JSON.stringify(
			{
				name: "mcp-fake-sdk",
				version: "1.0.0",
				type: "module",
				exports: {
					"./client": {
						import: "./dist/esm/client/index.js",
					},
				},
			},
			null,
			2,
		),
	);
	await Bun.write(
		path.join(sdkDir, "dist", "esm", "client", "index.js"),
		[
			'import { validate } from "./validator.js";',
			"export class Client { constructor(opts) { this.opts = opts; } }",
			'export const validated = validate({ type: "object" });',
		].join("\n"),
	);
	// validator.js uses a bare ESM import for ajv-formats
	await Bun.write(
		path.join(sdkDir, "dist", "esm", "client", "validator.js"),
		['import { limit } from "ajv-formats";', "export function validate(schema) { return limit(schema); }"].join("\n"),
	);

	// --- ajv-formats (CJS, uses require() for transitive bare dep) ---
	const ajvFormatsDir = path.join(nm, "ajv-formats");
	await fs.mkdir(path.join(ajvFormatsDir, "dist"), { recursive: true });
	await Bun.write(
		path.join(ajvFormatsDir, "package.json"),
		JSON.stringify(
			{
				name: "ajv-formats",
				version: "4.0.0",
				main: "dist/index.js",
				// ajv is an optional peer dep — this is the real-world trigger
				peerDependencies: { ajv: "^8.0.0" },
				peerDependenciesMeta: { ajv: { optional: true } },
			},
			null,
			2,
		),
	);
	await Bun.write(
		path.join(ajvFormatsDir, "dist", "index.js"),
		['const { limit } = require("./limit.js");', "module.exports = { limit };"].join("\n"),
	);
	// limit.js uses require("ajv") — the bare CJS specifier that fails in compiled mode
	await Bun.write(
		path.join(ajvFormatsDir, "dist", "limit.js"),
		[
			'const ajv = require("ajv");',
			"function limit(schema) { return schema; }",
			"module.exports = { limit };",
			"// reference ajv so it is not tree-shaken",
			"module.exports._ajvVersion = ajv.version || 'unknown';",
		].join("\n"),
	);

	// --- ajv (CJS, no exports field) ---
	const ajvDir = path.join(nm, "ajv");
	await fs.mkdir(path.join(ajvDir, "dist"), { recursive: true });
	await Bun.write(
		path.join(ajvDir, "package.json"),
		JSON.stringify(
			{
				name: "ajv",
				version: "8.20.0",
				main: "dist/ajv.js",
			},
			null,
			2,
		),
	);
	await Bun.write(
		path.join(ajvDir, "dist", "ajv.js"),
		[
			"function Ajv() {}",
			"Ajv.prototype.version = '8.20.0';",
			"module.exports = Ajv;",
			"module.exports.default = Ajv;",
		].join("\n"),
	);

	return root;
}

describe("transitive bare dependency resolution (pi-mcp-bridge ajv bug)", () => {
	it("rewrites require() calls to absolute paths in extension source", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rewrite-require-"));
		tempRoots.push(root);

		const nm = path.join(root, "node_modules");
		const ajvDir = path.join(nm, "ajv");
		await fs.mkdir(path.join(ajvDir, "dist"), { recursive: true });
		await Bun.write(
			path.join(ajvDir, "package.json"),
			JSON.stringify({ name: "ajv", version: "8.20.0", main: "dist/ajv.js" }, null, 2),
		);
		await Bun.write(path.join(ajvDir, "dist", "ajv.js"), "module.exports = {};\n");

		const importerPath = path.join(root, "limit.js");
		await Bun.write(
			importerPath,
			['const ajv = require("ajv");', 'const other = require("node:path");', "module.exports = { ajv };"].join("\n"),
		);

		const rewritten = await __rewriteExtensionBareRequiresForTests(await Bun.file(importerPath).text(), importerPath);

		// `require("ajv")` should be rewritten to an absolute path
		const ajvResolveMatch = rewritten.match(/require\(\s*["']([^"']+)["']\s*\)/g);
		expect(ajvResolveMatch).not.toBeNull();
		const requireSpecifiers = ajvResolveMatch!.map(m => m.match(/["']([^"']+)["']/)![1]);

		// "ajv" should have been rewritten to an absolute filesystem path
		const ajvRequires = requireSpecifiers.filter(s => s.includes("ajv"));
		expect(ajvRequires.length).toBe(1);
		expect(ajvRequires[0]).toContain(path.join("ajv", "dist", "ajv.js"));
		expect(ajvRequires[0]).not.toBe("ajv"); // must not be the bare specifier

		// `require("node:path")` should be left untouched (node: builtin)
		const nodePathRequires = requireSpecifiers.filter(s => s === "node:path");
		expect(nodePathRequires.length).toBe(1);
	});

	it("loadLegacyPiModule resolves a transitive bare dep chain with CJS require()", async () => {
		const root = await buildTransitiveBareDepTree();
		const entryPath = path.join(root, "node_modules", "test-plugin", "src", "index.ts");

		const mod = (await loadLegacyPiModule(entryPath)) as {
			clientName: string;
			default: (pi: unknown) => void;
		};

		// The Client class from the SDK was imported and used
		expect(mod.clientName).toBe("Client");
		expect(typeof mod.default).toBe("function");
	});

	it("loadLegacyPiModule resolves require() for a bare CJS transitive dep", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-cjs-require-"));
		tempRoots.push(root);

		const nm = path.join(root, "node_modules");

		// Plugin entry (ESM) that imports a CJS dep via bare specifier
		const pluginDir = path.join(nm, "cjs-importer");
		await fs.mkdir(path.join(pluginDir, "src"), { recursive: true });
		await Bun.write(
			path.join(pluginDir, "package.json"),
			JSON.stringify({ name: "cjs-importer", version: "1.0.0", type: "module" }, null, 2),
		);
		await Bun.write(
			path.join(pluginDir, "src", "index.ts"),
			[
				'import { value } from "cjs-dep";',
				"export const captured = value;",
				"export default function (pi) { void pi; }",
			].join("\n"),
		);

		// CJS dep that uses require() for a transitive bare dep
		const cjsDepDir = path.join(nm, "cjs-dep");
		await fs.mkdir(path.join(cjsDepDir, "dist"), { recursive: true });
		await Bun.write(
			path.join(cjsDepDir, "package.json"),
			JSON.stringify({ name: "cjs-dep", version: "1.0.0", main: "dist/index.js" }, null, 2),
		);
		await Bun.write(
			path.join(cjsDepDir, "dist", "index.js"),
			['const { greeting } = require("cjs-transitive");', "module.exports = { value: greeting };"].join("\n"),
		);

		// Transitive CJS dep
		const transitiveDir = path.join(nm, "cjs-transitive");
		await fs.mkdir(path.join(transitiveDir, "dist"), { recursive: true });
		await Bun.write(
			path.join(transitiveDir, "package.json"),
			JSON.stringify({ name: "cjs-transitive", version: "1.0.0", main: "dist/index.js" }, null, 2),
		);
		await Bun.write(
			path.join(transitiveDir, "dist", "index.js"),
			'module.exports = { greeting: "hello-from-transitive" };\n',
		);

		const entryPath = path.join(pluginDir, "src", "index.ts");
		const mod = (await loadLegacyPiModule(entryPath)) as { captured: string };

		// The require() chain: cjs-dep → require("cjs-transitive") → greeting
		expect(mod.captured).toBe("hello-from-transitive");
	});
});
