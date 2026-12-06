import { describe, expect, test } from "bun:test";

import { smtpRejection } from "./send";

const failure = (fields: { responseCode?: number; code?: string }) => Object.assign(new Error("smtp"), fields);

describe("smtpRejection", () => {
	test("a 5xx reply is permanent and a 4xx reply temporary, whatever nodemailer's code", () => {
		expect(smtpRejection(failure({ responseCode: 550, code: "EENVELOPE" }))).toBe("permanent");
		expect(smtpRejection(failure({ responseCode: 554, code: "EMESSAGE" }))).toBe("permanent");
		expect(smtpRejection(failure({ responseCode: 451, code: "EENVELOPE" }))).toBe("temporary");
		expect(smtpRejection(failure({ responseCode: 421 }))).toBe("temporary");
	});

	test("nodemailer's refusal of the mail itself is permanent, a local socket failure temporary", () => {
		for (const code of ["EENVELOPE", "EMESSAGE", "EINVALIDRECIPIENT", "eenvelope"]) expect(smtpRejection(failure({ code }))).toBe("permanent");
		for (const code of ["EADDRINUSE", "EADDRNOTAVAIL"]) expect(smtpRejection(failure({ code }))).toBe("temporary");
	});

	test("anything else is no known rejection: the mail may have been taken", () => {
		for (const error of [failure({}), failure({ code: "ECONNRESET" }), failure({ code: "ETIMEDOUT" }), failure({ responseCode: 250 }), failure({ responseCode: 354 }), "string", undefined, null]) {
			expect(smtpRejection(error)).toBeUndefined();
		}
	});
});
