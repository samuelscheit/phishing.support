import { Snowflake } from "@sapphire/snowflake";

const snowflake = new Snowflake(new Date("2024-01-01T00:00:00.000Z"));
const MAX_ID = 2n ** 63n - 1n;

export function generateId(): bigint {
	return snowflake.generate();
}

/** Whether `value` is a row id: decimal digits within SQLite's signed 64-bit integers. */
export function isId(value: string): boolean {
	return /^\d{1,19}$/.test(value) && BigInt(value) <= MAX_ID;
}

/** Parse a row id string safely; returns `undefined` instead of throwing on malformed or out-of-range ids. */
export function parseId(value: string): bigint | undefined {
	return isId(value) ? BigInt(value) : undefined;
}

/** One id or many as a list: lookups by id take either, so a read model loads many rows in one query. */
export function idList(ids: bigint | readonly bigint[]): bigint[] {
	return typeof ids === "bigint" ? [ids] : [...ids];
}

// @ts-ignore
BigInt.prototype.toJSON = function (): string {
	return this.valueOf().toString();
};
