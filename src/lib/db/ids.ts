import { Snowflake } from "@sapphire/snowflake";

const snowflake = new Snowflake(new Date("2024-01-01T00:00:00.000Z"));

export function generateId(): bigint {
	return snowflake.generate();
}

/** One id or many as a list: lookups by id take either, so a read model loads many rows in one query. */
export function idList(ids: bigint | readonly bigint[]): bigint[] {
	return typeof ids === "bigint" ? [ids] : [...ids];
}

// @ts-ignore
BigInt.prototype.toJSON = function (): string {
	return this.valueOf().toString();
};
