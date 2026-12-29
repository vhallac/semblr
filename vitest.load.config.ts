import { defineConfig, defaultExclude } from "vitest/config";

export default defineConfig({
	test: {
		include: ["scripts/digest-all.load.test.ts"],
		exclude: defaultExclude,
		execArgv: ["--expose-gc"],
	},
});
