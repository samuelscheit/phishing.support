import { randomBytes } from "node:crypto";

import type { ExfiltrationCanaries } from "./types";

/**
 * NANPA reserves 555-0100 through 555-0199 for fictitious, non-working numbers
 * (nanpa.com, 555 line numbers: "will remain reserved for entertainment/advertising").
 * A probe phone drawn from that span cannot reach a subscriber, and the area code
 * is fixed so the only variation is the line inside the reserved block.
 */
const FICTIONAL_AREA_CODE = "212";
const FICTIONAL_LINE_FIRST = 100;
const FICTIONAL_LINE_COUNT = 100;

/** A non-working North American number inside NANPA's fictitious 555-0100..0199 block. */
export function fictionalPhone(lineIndex: number): string {
	if (!Number.isInteger(lineIndex) || lineIndex < 0 || lineIndex >= FICTIONAL_LINE_COUNT) {
		throw new RangeError("A fictional probe line index must be an integer from 0 to 99.");
	}
	// The line is the last four digits: 0100 through 0199, so the full number is
	// +1 212 555 0100 .. +1 212 555 0199.
	const line = String(FICTIONAL_LINE_FIRST + lineIndex).padStart(4, "0");
	return `+1${FICTIONAL_AREA_CODE}555${line}`;
}

/** Text that holds a canary `createExfiltrationCanaries` makes: its marker (in the password too) or its email's domain. */
export const CANARY_TEXT = /psprobe_[0-9a-f]{16}|probe-canary\.invalid/i;

function randomDigits(random: (size: number) => Buffer, length: number): string {
	return [...random(length)].map((value) => String(value % 10)).join("");
}

/**
 * Shift every digit by +1 (mod 10) until the 6-digit code does not appear
 * inside any of the longer numeric canaries (`cardNumber`, `phone`). Because
 * rotating every digit visits 10 completely disjoint digit patterns while a
 * 16-digit card and 11-digit phone hold at most 17 6-digit windows (with at
 * most 9 distinct first digits blocked across rotations), a disjoint code is
 * always found deterministically.
 */
function disjointCode(initial: string, forbidden: readonly string[]): string {
	let code = initial;
	for (let shift = 0; shift < 10; shift++) {
		if (!forbidden.some((value) => value.includes(code))) return code;
		code = [...code].map((digit) => String((Number(digit) + 1) % 10)).join("");
	}
	return code;
}

export function createExfiltrationCanaries(random: (size: number) => Buffer = randomBytes): ExfiltrationCanaries {
	const suffix = random(8).toString("hex");
	const marker = `psprobe_${suffix}`;
	const cardPrefix = randomDigits(random, 15);
	const sum = [...cardPrefix].reduce((total, digit, index) => {
		let value = Number(digit);
		if (index % 2 === 0) value = value * 2 > 9 ? value * 2 - 9 : value * 2;
		return total + value;
	}, 0);
	const cardNumber = `${cardPrefix}${(10 - sum % 10) % 10}`;
	const phone = fictionalPhone(random(2).readUInt16BE(0) % FICTIONAL_LINE_COUNT);
	// Generated independently of `cardNumber` so a payment SDK's 6-digit card
	// BIN lookup (`bin_prefix=…`) never falsely matches `oneTimeCode`
	// (production case 388188036476702722).
	const oneTimeCode = disjointCode(randomDigits(random, 6), [cardNumber, phone]);
	return {
		marker,
		// `.invalid` is reserved by RFC 6761 for names that never resolve, so the
		// address cannot deliver to anyone, while its shape passes format checks.
		email: `probe.${suffix}@probe-canary.invalid`,
		password: `A9!${marker}!qZ`,
		phone,
		cardNumber,
		oneTimeCode,
	};
}
