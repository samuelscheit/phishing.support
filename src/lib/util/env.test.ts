import { describe, expect, test } from "bun:test";

import { envBool } from "./env";

describe("envBool", () => {
	test("only 1, true and yes are on, in any case and with surrounding blanks", () => {
		for (const value of ["1", "true", "yes", "TRUE", " Yes ", "\ttrue\n"]) expect(envBool("FLAG", false, { FLAG: value })).toBe(true);
		for (const value of ["0", "false", "no", "off", "on", "enabled", "2", "truthy"]) expect(envBool("FLAG", true, { FLAG: value })).toBe(false);
	});

	test("an unset or blank flag is its fallback", () => {
		for (const environment of [{}, { FLAG: "" }, { FLAG: "   " }, { FLAG: undefined }]) {
			expect(envBool("FLAG", true, environment)).toBe(true);
			expect(envBool("FLAG", false, environment)).toBe(false);
		}
	});

	test("reads the process environment by default", () => {
		const original = process.env.ENV_BOOL_TEST_FLAG;
		try {
			process.env.ENV_BOOL_TEST_FLAG = "yes";
			expect(envBool("ENV_BOOL_TEST_FLAG", false)).toBe(true);
			delete process.env.ENV_BOOL_TEST_FLAG;
			expect(envBool("ENV_BOOL_TEST_FLAG", false)).toBe(false);
		} finally {
			if (original === undefined) delete process.env.ENV_BOOL_TEST_FLAG;
			else process.env.ENV_BOOL_TEST_FLAG = original;
		}
	});
});
