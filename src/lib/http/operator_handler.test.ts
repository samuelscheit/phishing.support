import { describe, expect, test } from "bun:test";

import { OperatorActionError } from "../abuse/approval/operator_error";
import { isId, operatorBatch, parseId } from "./operator_handler";

const answer = async (response: Response) => ({ status: response.status, body: await response.json() });
const refuse = (message: string) => async () => { throw new OperatorActionError(message); };

describe("an operator batch", () => {
	test("takes every item it can: 200 with each refusal by id", async () => {
		const taken: string[] = [];
		const result = await answer(await operatorBatch(["a", "b", "c"], (item) => item, async (item) => {
			if (item === "b") await refuse("Taken already.")();
			taken.push(item);
		}));
		expect(taken).toEqual(["a", "c"]);
		expect(result).toEqual({ status: 200, body: { done: 2, failures: [{ id: "b", error: "Taken already." }] } });
	});

	test("refused whole: 409 with the one reason, or the first of several", async () => {
		expect(await answer(await operatorBatch(["a"], (item) => item, refuse("Taken already.")))).toEqual({ status: 409, body: { error: "Taken already.", done: 0, failures: [{ id: "a", error: "Taken already." }] } });
		const several = await answer(await operatorBatch(["a", "b"], (item) => item, async (item) => refuse(`No ${item}.`)()));
		expect(several).toMatchObject({ status: 409, body: { error: "No a. (and 1 more failed)", done: 0 } });
	});

	test("a fault, not a refusal, answers 500 even when other items were taken", async () => {
		const original = console.error;
		console.error = () => undefined;
		try {
			const result = await answer(await operatorBatch(["a", "b"], (item) => item, async (item) => {
				if (item === "b") throw new Error("database is locked");
			}));
			expect(result).toEqual({ status: 500, body: { error: "database is locked", done: 1, failures: [{ id: "b", error: "database is locked" }] } });
		} finally {
			console.error = original;
		}
	});
});

describe("row ids", () => {
	test("are decimal digits within SQLite's signed 64-bit integers", () => {
		expect(isId("9223372036854775807")).toBeTrue();
		for (const value of ["9223372036854775808", "99999999999999999999", "", "-1", "1e3", " 1"]) expect(isId(value)).toBeFalse();
		expect(parseId("42")).toBe(42n);
		expect(parseId("9223372036854775808")).toBeUndefined();
	});
});
