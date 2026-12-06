import { afterEach, describe, expect, test } from "bun:test";

import { smtpConfigured, smtpTransport } from "./config";

const NAMES = ["SMTP_HOST", "SMTP_USER", "SMTP_PASS", "SMTP_PORT", "SMTP_SECURE"] as const;
const original = Object.fromEntries(NAMES.map((name) => [name, process.env[name]]));
const restore = () => {
	for (const [name, value] of Object.entries(original)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
};
afterEach(restore);

const configure = () => Object.assign(process.env, { SMTP_HOST: "smtp.test.invalid", SMTP_USER: "relay-user", SMTP_PASS: "relay-pass" });

describe("SMTP transport", () => {
	test("is there exactly while SMTP is configured, also when asked before the settings arrive", () => {
		for (const name of NAMES) delete process.env[name];
		expect(smtpConfigured()).toBe(false);
		expect(smtpTransport()).toBeUndefined();

		configure();
		expect(smtpConfigured()).toBe(true);
		const transport = smtpTransport();
		expect(transport).toBeDefined();
		expect(smtpTransport()).toBe(transport!);

		for (const name of ["SMTP_HOST", "SMTP_USER", "SMTP_PASS"] as const) {
			configure();
			delete process.env[name];
			expect(smtpConfigured()).toBe(false);
			expect(smtpTransport()).toBeUndefined();
		}
	});

	test("is rebuilt when the relay settings change, not kept for the old ones", () => {
		configure();
		const first = smtpTransport();
		process.env.SMTP_PASS = "rotated-pass";
		const rotated = smtpTransport();
		expect(rotated).toBeDefined();
		expect(rotated).not.toBe(first!);
		process.env.SMTP_PORT = "465";
		expect(smtpTransport()).not.toBe(rotated!);
	});
});
