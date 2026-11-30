import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const loaderSource = `
export async function load(url, context, nextLoad) {
	if (url.endsWith("/index-runtime.js")) console.log("LOADED:index-runtime");
	if (url.endsWith("/tui-runtime.js")) console.log("LOADED:tui-runtime");
	return nextLoad(url, context);
}
`;

function runProbe(entrypoint: "index" | "tui", invoke: boolean): string {
	const entryUrl = pathToFileURL(join(process.cwd(), "dist", `${entrypoint}.js`)).href;
	const invocation = entrypoint === "index"
		? 'await imported.default.setup({}).catch(() => {});'
		: 'await imported.default.tui({}, {}, {}).catch(() => {});';
	const script = `
		console.log("IMPORTING");
		const imported = await import(${JSON.stringify(entryUrl)});
		console.log("IMPORTED");
		${invoke ? invocation : ""}
		console.log("DONE");
	`;
	const loaderUrl = pathToFileURL(join(probeDir, "loader.mjs")).href;
	const result = spawnSync(process.execPath, [
		"--no-warnings",
		"--experimental-loader",
		loaderUrl,
		"--input-type=module",
		"--eval",
		script,
	], {
		cwd: process.cwd(),
		encoding: "utf8",
		timeout: 10_000,
	});
	expect(result.status).toBe(0);
	return `${result.stdout}\n${result.stderr}`;
}

let probeDir = "";

beforeAll(() => {
	probeDir = mkdtempSync(join(tmpdir(), "lazy-entrypoint-probe-"));
	writeFileSync(join(probeDir, "loader.mjs"), loaderSource);
});

afterAll(() => {
	rmSync(probeDir, { recursive: true, force: true });
});

describe("lazy public entrypoints", () => {
	it("imports dist/index.js without loading the runtime graph", () => {
		const output = runProbe("index", false);
		expect(output).toContain("IMPORTED");
		expect(output).not.toContain("LOADED:index-runtime");
	});

	it("loads the plugin runtime when a host invokes setup", () => {
		const output = runProbe("index", true);
		expect(output).toContain("LOADED:index-runtime");
	});

	it("imports dist/tui.js without loading the TUI runtime graph", () => {
		const output = runProbe("tui", false);
		expect(output).toContain("IMPORTED");
		expect(output).not.toContain("LOADED:tui-runtime");
	});

	it("loads the TUI runtime when a host invokes the tui hook", () => {
		const output = runProbe("tui", true);
		expect(output).toContain("LOADED:tui-runtime");
	});
});
