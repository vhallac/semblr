import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["lib/**/*.test.ts", "scripts/**/*.test.ts"],
		// The SC-2 heap-bound probe (lib/bm25-store.test.ts) measures real heap
		// growth via gc(); --expose-gc makes that probe measure instead of
		// self-skipping (findings.md, operator decision — the flag rides on the
		// runner; vitest has no --expose-gc CLI flag, so it goes via execArgv).
		poolOptions: { threads: { execArgv: ["--expose-gc"] } },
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
