import { defineConfig, defaultExclude } from "vitest/config";

export default defineConfig({
	test: {
		include: ["lib/**/*.test.ts", "scripts/**/*.test.ts"],
		exclude: [...defaultExclude, "scripts/digest-all.load.test.ts"],
		// The SC-2 heap-bound probe (lib/bm25-store.test.ts) measures real heap
		// growth via gc(); --expose-gc makes that probe measure instead of
		// self-skipping. Vitest 4 passes node flags to test workers via the
		// top-level `test.execArgv` (poolOptions was removed in Vitest 4 and
		// ignored its execArgv there).
		execArgv: ["--expose-gc"],
		coverage: {
			provider: "v8",
			include: ["lib/**/*.ts", "scripts/**/*.ts"],
			exclude: ["**/*.test.ts"],
			thresholds: {
				branches: 80,
				functions: 80,
				lines: 80,
				statements: 80,
			},
		},
	},
});
