import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const justRoot = fileURLToPath(new URL("..", import.meta.url));

describe("golden evaluation recipes", () => {
	const justfile = fs.readFileSync(new URL("../justfile", import.meta.url), "utf8");

	it.each([
		["eval-golden", ""],
		["eval-golden-similarity", "--mode similarity"],
		["eval-golden-tool", "--mode tool"],
	])("provides %s with the expected mode filter", (recipe, modeFlag) => {
		const header = justfile.match(new RegExp(`^${recipe} ([^:]*):[\n]`, "m"))?.[1] ?? "";
		// Recipe bodies are indented lines; capture up to the next unindented line
		// so an all-modes recipe does not swallow a following filtered recipe.
		const body = justfile.match(new RegExp(`^${recipe} corpus.*:[\n]((?:    [^\n]*[\n])+)`, "m"))?.[1];

		// Frozen tier: the recipe default stays the frozen labels artifact.
		expect(header).toContain('golden="docs/eval/golden-labels.local.json"');
		expect(body).toContain("--golden {{golden}}");
		expect(body).toContain("--sessions {{corpus}}/sessions");
		if (modeFlag) {
			expect(body).toContain(modeFlag);
		} else {
			expect(body).not.toContain("--mode");
		}
	});
});
describe("expanded local tier recipes (issue #165 SC-10)", () => {
	const justfile = fs.readFileSync(new URL("../justfile", import.meta.url), "utf8");

	const recipeBody = (recipe: string): string =>
		justfile.match(new RegExp(`^${recipe} [^:]*:[\n]((?:    [^\n]*[\n])+)`, "m"))?.[1] ?? "";
	const recipeHeader = (recipe: string): string =>
		justfile.match(new RegExp(`^${recipe} ([^:\n]*):[\n]`, "m"))?.[1] ?? "";

	it("separates expanded artifacts from the frozen defaults", () => {
		// Expanded pool/worksheet/labels/baseline declare distinct local defaults.
		expect(recipeHeader("build-pool-expanded")).toContain('out="docs/eval/golden-pool.expanded.local.json"');
		expect(recipeHeader("build-pool-expanded")).toContain('worksheet="docs/eval/golden-worksheet.expanded.local.md"');
		// The expanded build defaults its baseline to the expanded report so the
		// replayable universe is the sampled corpus's own run, not the frozen one.
		expect(recipeHeader("build-pool-expanded")).toContain('baseline="docs/eval/baseline-expanded.local.json"');
		expect(recipeHeader("ingest-labels-expanded")).toContain('pool="docs/eval/golden-pool.expanded.local.json"');
		expect(recipeHeader("ingest-labels-expanded")).toContain(
			'worksheet="docs/eval/golden-worksheet.expanded.local.md"',
		);
		expect(recipeHeader("ingest-labels-expanded")).toContain('out="docs/eval/golden-labels.expanded.local.json"');
		expect(recipeHeader("eval-expanded")).toContain('golden="docs/eval/golden-labels.expanded.local.json"');
		expect(recipeHeader("build-baseline-expanded")).toContain('out="docs/eval/baseline-expanded.local.json"');
		// The judge pre-fills the expanded worksheet and its report stays in the
		// expanded tier (issue #173).
		expect(recipeHeader("label-pool-expanded")).toContain('pool="docs/eval/golden-pool.expanded.local.json"');
		expect(recipeHeader("label-pool-expanded")).toContain('out="docs/eval/golden-worksheet.expanded.local.md"');
		expect(recipeHeader("label-pool-expanded")).toContain(
			'report="docs/eval/golden-judge-report.expanded.local.json"',
		);
	});

	it("never points an expanded recipe at a frozen-tier artifact", () => {
		const recipes = [
			"build-pool-expanded",
			"ingest-labels-expanded",
			"label-pool-expanded",
			"eval-expanded",
			"eval-expanded-similarity",
			"eval-expanded-tool",
			"build-baseline-expanded",
		];
		for (const recipe of recipes) {
			const body = recipeBody(recipe);
			expect(body, recipe).toBeTruthy();
			expect(body, `${recipe} touches frozen pool`).not.toContain("golden-pool.local.json");
			expect(body, `${recipe} touches frozen worksheet`).not.toContain("golden-worksheet.local.md");
			expect(body, `${recipe} touches frozen labels`).not.toContain("golden-labels.local.json");
			expect(body, `${recipe} touches frozen weak baseline`).not.toContain("baseline-weak");
		}
	});

	it("keeps the frozen defaults byte-stable for the original invocations", () => {
		// The original frozen invocations pass no paths; defaults must stay put.
		expect(justfile).toMatch(
			/^build-golden-pool corpus out="docs\/eval\/golden-pool\.local\.json" worksheet="docs\/eval\/golden-worksheet\.local\.md":$/m,
		);
		expect(justfile).toMatch(
			/^ingest-golden-labels pool="docs\/eval\/golden-pool\.local\.json" worksheet="docs\/eval\/golden-worksheet\.local\.md" out="docs\/eval\/golden-labels\.local\.json":$/m,
		);
		// The frozen pool build keeps its original hardcoded baseline (the committed
		// weak baseline), never the expanded report.
		expect(recipeBody("build-golden-pool")).not.toContain("baseline-expanded");
	});

	it("passes the corpus hash through to ingest when one is supplied", () => {
		// Behavioral: dry-run the recipe with and without a positional corpus and
		// compare the rendered command. The corpus parameter is first so the
		// documented positional usage (`just ingest-labels-expanded <corpus>`) works.
		// A shebang recipe renders its dry-run script on stderr.
		const render = (args: string[]): string => {
			const run = spawnSync("just", ["--dry-run", "ingest-labels-expanded", ...args], {
				cwd: justRoot,
				encoding: "utf8",
			});
			expect(run.status).toBe(0);
			return run.stdout + run.stderr;
		};
		const withCorpus = render(["/tmp/a-corpus"]);
		const withoutCorpus = render([]);
		// With a corpus the rendered condition passes the path; without one the
		// rendered condition is always false ([ -n "" ]), so --corpus is never
		// appended at runtime.
		expect(withCorpus).toContain('if [ -n "/tmp/a-corpus" ]; then args+=(--corpus "/tmp/a-corpus"); fi');
		expect(withoutCorpus).toContain('if [ -n "" ]; then args+=(--corpus ""); fi');
		// Both invocations keep the expanded defaults; neither touches frozen paths.
		for (const run of [withCorpus, withoutCorpus]) {
			expect(run).toContain('--pool "docs/eval/golden-pool.expanded.local.json"');
			expect(run).toContain('--out "docs/eval/golden-labels.expanded.local.json"');
			expect(run).not.toContain("golden-pool.local.json");
		}
	});

	it("ignores expanded local artifacts in git", () => {
		const gitignore = fs.readFileSync(new URL("../.gitignore", import.meta.url), "utf8");
		expect(gitignore).toContain("docs/eval/*.expanded.local.json");
		expect(gitignore).toContain("docs/eval/*.expanded.local.md");
	});
});
