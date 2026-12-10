import { describe, expect, test } from "bun:test";

import { createIanaRegistrarLookup, normalizeRegistrarName, parseIanaRegistrarCsv } from "./iana_registrars";

const SAMPLE_CSV = [
	`"ID",Registrar Name,Status,RDAP Base URL`,
	`1,Reserved,Reserved,`,
	`4,"Advanced Systems Consulting, Inc.",Terminated,`,
	`146,"GoDaddy.com, LLC",Accredited,https://rdap.godaddy.com/v1/`,
	`1505,"Gransy, s.r.o.",Accredited,https://rdap.regtons.com/`,
	`9001,"Acme, Inc.",Accredited,http://insecure.example/`,
	`9002,"Duplicate Co., Ltd.",Accredited,https://rdap.dup1.example/`,
	`9003,"Duplicate Co Ltd",Accredited,https://rdap.dup2.example/`,
].join("\r\n");

describe("IANA registrar registry", () => {
	test("normalizes legal names and strips trailing parenthetical URLs", () => {
		expect(normalizeRegistrarName("Gransy s.r.o. ( https://nic.at/registrar/609 )")).toBe("gransy sro");
		expect(normalizeRegistrarName("Gransy, s.r.o.")).toBe("gransy sro");
		expect(normalizeRegistrarName("GoDaddy.com, LLC")).toBe("godaddycom llc");
	});

	test("parses only Accredited entries and requires HTTPS RDAP base URLs", () => {
		const parsed = parseIanaRegistrarCsv(SAMPLE_CSV);
		expect(parsed.map((r) => r.id)).toEqual([146, 1505, 9001, 9002, 9003]);
		expect(parsed.find((r) => r.id === 1505)).toEqual({
			id: 1505,
			name: "Gransy, s.r.o.",
			rdapBaseUrl: "https://rdap.regtons.com/",
		});
		expect(parsed.find((r) => r.id === 9001)?.rdapBaseUrl).toBeUndefined();
	});

	test("matches by exact ID or unambiguous normalized legal name, never ambiguous names", async () => {
		const lookup = createIanaRegistrarLookup(async () => SAMPLE_CSV);

		expect(await lookup({ name: "Gransy s.r.o. ( https://nic.at/registrar/609 )" })).toEqual({
			id: 1505,
			name: "Gransy, s.r.o.",
			rdapBaseUrl: "https://rdap.regtons.com/",
		});
		expect(await lookup({ id: 146 })).toEqual({
			id: 146,
			name: "GoDaddy.com, LLC",
			rdapBaseUrl: "https://rdap.godaddy.com/v1/",
		});
		expect(await lookup({ name: "Duplicate Co., Ltd." })).toBeUndefined();
		expect(await lookup({ id: 9002 })).toEqual({
			id: 9002,
			name: "Duplicate Co., Ltd.",
			rdapBaseUrl: "https://rdap.dup1.example/",
		});
		expect(await lookup({ name: "Unknown Local Registrar GmbH" })).toBeUndefined();
	});

	test("caches successful loads for a day and does not cache failed loads", async () => {
		let calls = 0;
		let nowMs = 1_000_000;
		let fail = true;
		const lookup = createIanaRegistrarLookup(async () => {
			calls++;
			if (fail) throw new Error("network down");
			return SAMPLE_CSV;
		}, () => nowMs);

		await expect(lookup({ id: 1505 })).rejects.toThrow("network down");
		fail = false;
		expect((await lookup({ id: 1505 }))?.id).toBe(1505);
		expect((await lookup({ id: 146 }))?.id).toBe(146);
		expect(calls).toBe(2);

		nowMs += 24 * 60 * 60 * 1000 + 1;
		expect((await lookup({ id: 1505 }))?.id).toBe(1505);
		expect(calls).toBe(3);
	});
});
