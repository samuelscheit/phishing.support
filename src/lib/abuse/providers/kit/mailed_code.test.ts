import { beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { useTemporaryDatabase } from "../../../db/test_helpers";

import type { ImapConfig } from "../../../mail/config";

import { ALIBABA_CLOUD_PROVIDER } from "../alibaba_cloud/definition";
import { GNAME_PROVIDER } from "../gname/definition";
import { lockExpiry } from "../../persistence/locks";
import { ProviderSubmissionNotSentError } from "../submission_contracts";
import { codeMailbox, codeRefusal, mailedCodeFrom, mailedCodeReader, type MailedCodeIo, type MailedCodeSpec } from "./mailed_code";

// Code mailbox leases and claimed code mails live in `abuse_locks`.
useTemporaryDatabase();

type FakeMessage = { uid: number; date?: Date; from: string; subject: string; html?: string; text?: string; hideMyEmail?: string[]; messageId?: string };

/** The mailbox the fake IMAP server serves, and what the reader asked of it. */
const server = {
	folders: {} as Record<string, FakeMessage[]>,
	searches: [] as Array<{ folder: string; query: Record<string, unknown> }>,
	sourceFetches: [] as number[][],
	headerFetches: [] as string[][],
	locks: [] as Array<{ folder: string; readOnly?: boolean; released: boolean }>,
	loggedOut: 0,
	connected: 0,
	/** Runs when the reader sleeps between polls, which the tests shorten to a few milliseconds. */
	onSleep: undefined as undefined | ((poll: number) => void),
	sleeps: 0,
};

function rfc822(message: FakeMessage): Buffer {
	const body = message.html ?? message.text ?? "";
	return Buffer.from([`From: <${message.from}>`, `Subject: ${message.subject}`, `Content-Type: ${message.html ? "text/html" : "text/plain"}; charset=utf-8`, "", body].join("\r\n"));
}

class FakeImapFlow {
	private folder = "";
	constructor(readonly options: unknown) {}
	async connect() { server.connected += 1; }
	async logout() { server.loggedOut += 1; }
	async getMailboxLock(folder: string, options?: { readOnly?: boolean }) {
		this.folder = folder;
		const lock = { folder, readOnly: options?.readOnly, released: false };
		server.locks.push(lock);
		return { release: () => { lock.released = true; } };
	}
	async search(query: Record<string, unknown>) {
		server.searches.push({ folder: this.folder, query });
		const uids = (server.folders[this.folder] ?? []).map((message) => message.uid);
		if (typeof query.uid !== "string") return uids;
		// IMAP's "n:*" range always includes the newest message, even when n is past it.
		const from = Number(query.uid.split(":")[0]);
		const matching = uids.filter((uid) => uid >= from);
		return matching.length > 0 || uids.length === 0 ? matching : [Math.max(...uids)];
	}
	async *fetch(uids: number[], query: { source?: boolean; headers?: string[] }) {
		if (query.source) server.sourceFetches.push(uids);
		if (query.headers) server.headerFetches.push(query.headers);
		for (const message of server.folders[this.folder] ?? []) {
			if (!uids.includes(message.uid)) continue;
			// As imapflow answered for GNAME's relayed code in production: the named fields only, the name lower-cased, and a blank line.
			const headers = query.headers ? Buffer.from(`${(message.hideMyEmail ?? []).map((value) => `x-icloud-hme: ${value}\r\n`).join("")}\r\n`) : undefined;
			yield { uid: message.uid, envelope: { date: message.date, from: [{ address: message.from }], subject: message.subject, ...(message.messageId ? { messageId: message.messageId } : {}) }, ...(headers ? { headers } : {}), ...(query.source ? { source: rfc822(message) } : {}) };
		}
	}
}

const mailbox: ImapConfig = { host: "imap.test", port: 993, secure: true, user: "u", pass: "p", mailboxes: ["INBOX"], sharedMailboxes: ["Shared"], intakeAddress: "inbox@replies.example.com" };

/** The mailbox settings, the fake mailbox and a short, counted pause; injected, so nothing leaks in or out. */
const io: MailedCodeIo = {
	config: () => mailbox,
	imap: (options) => new FakeImapFlow(options) as never,
	sleep: async () => { server.sleeps += 1; server.onSleep?.(server.sleeps); await new Promise((resolve) => setTimeout(resolve, 5)); },
};
beforeEach(() => {
	server.folders = {};
	server.searches = [];
	server.sourceFetches = [];
	server.headerFetches = [];
	server.locks = [];
	server.loggedOut = 0;
	server.connected = 0;
	server.onSleep = undefined;
	server.sleeps = 0;
});

const alibaba = ALIBABA_CLOUD_PROVIDER.codeMail;
const ALIBABA_HTML = `<html><body><p>Dear sup****@phishing.support :</p><p>Please enter the code to verify your account.</p><p style="font-size:24px"><b>346070</b></p><p>Note: After your account is verified, you can log in. Ticket 998877 Phone 5550123 Year 2026</p></body></html>`;
const ALIBABA_FROM = "system-sg@notice.alibabacloud.com";
const ALIBABA_SUBJECT = "Verification Code from Alibaba Group";

describe("mailedCodeFrom with Alibaba Cloud's spec", () => {
	const mail = (overrides: Partial<{ from: string; subject: string; body: string }> = {}) => mailedCodeFrom(alibaba, { from: ALIBABA_FROM, subject: ALIBABA_SUBJECT, body: ALIBABA_HTML, ...overrides });

	test("extracts the code from the live mail", () => {
		expect(mail()).toBe("346070");
		// The mail as plain text, as the live one's text part reads.
		expect(mail({ body: "Dear sup****@phishing.support : Please enter the code to verify your account. 346070 Note: After your account ..." })).toBe("346070");
	});

	test("does not mistake the account's other numbers for the code", () => {
		expect(mail({ body: "Ticket 998877. Please enter the code to verify your account. 123456 Note: Year 202611, call 555012" })).toBe("123456");
		expect(mail({ body: "Case 998877 opened. Please enter the code to verify your account. Thanks" })).toBeUndefined();
		expect(mail({ body: "Please enter the code to verify your account. 12345 and 1234567" })).toBeUndefined();
		expect(mail({ body: "Please enter the code to verify your account. 3460701" })).toBeUndefined();
		expect(mail({ body: "Your login code is 346070" })).toBeUndefined();
	});

	test("tolerates markup, entities and line breaks between the sentence and the code", () => {
		expect(mail({ body: "<p>Please enter the code to verify your account.</p>\n\n<td>&nbsp;<b>346070</b></td>" })).toBe("346070");
		expect(mail({ body: "PLEASE ENTER THE CODE TO VERIFY YOUR ACCOUNT\n346070" })).toBe("346070");
	});

	test("accepts the sender's own domain and its subdomains, in any case, and nothing that merely resembles it", () => {
		expect(mail({ from: "system-sg@notice.alibabacloud.com" })).toBe("346070");
		expect(mail({ from: "system@alibabacloud.com" })).toBe("346070");
		expect(mail({ from: "System@Notice.AlibabaCloud.COM" })).toBe("346070");
		expect(mail({ from: "system@a.b.alibabacloud.com" })).toBe("346070");
		for (const from of ["system@alibabacloud.com.evil.example", "system@notalibabacloud.com", "system@alibabacloud.co", "system@evil.example", "alibabacloud.com", "", "system@notice.alibaba.com", "system@alibabacloud.com@evil.example"]) {
			expect(mail({ from })).toBeUndefined();
		}
	});

	test("needs the verification-code subject, case-insensitively", () => {
		expect(mail({ subject: "VERIFICATION CODE from Alibaba Group" })).toBe("346070");
		expect(mail({ subject: "Your Alibaba Cloud invoice" })).toBeUndefined();
		expect(mail({ subject: "" })).toBeUndefined();
	});
});

describe("mailedCodeReader against the mailbox", () => {
	const requestedAt = new Date("2026-11-20T10:00:00Z");
	const at = (offsetMs: number) => new Date(requestedAt.getTime() + offsetMs);
	const code = (uid: number, overrides: Partial<FakeMessage> = {}): FakeMessage => ({ uid, date: at(10_000), from: ALIBABA_FROM, subject: ALIBABA_SUBJECT, html: ALIBABA_HTML, ...overrides });
	const spec: MailedCodeSpec = { ...alibaba, waitMs: 200 };

	test("finds a code mailed from a subdomain: the IMAP search is by time only, the sender is matched from the envelope", async () => {
		server.folders.INBOX = [code(1)];
		await expect(mailedCodeReader(spec, io)(requestedAt)).resolves.toBe("346070");
		expect(server.searches).toHaveLength(1);
		const [{ query }] = server.searches;
		expect(Object.keys(query)).toEqual(["since"]);
		expect(query.since).toEqual(at(-60_000));
		// Read-only locks, always released, and the connection closed.
		expect(server.locks).toEqual([{ folder: "INBOX", readOnly: true, released: true }]);
		expect(server.loggedOut).toBe(1);
	});

	test("downloads only the mails whose sender matches", async () => {
		server.folders.INBOX = [
			code(1, { from: "promo@notalibabacloud.com" }),
			code(2, { from: "friend@gmail.com", subject: "Verification code", html: "Please enter the code to verify your account. 111111" }),
			code(3),
		];
		await expect(mailedCodeReader(spec, io)(requestedAt)).resolves.toBe("346070");
		expect(server.sourceFetches).toEqual([[3]]);
	});

	test("a lookalike sender's code is never returned", async () => {
		server.folders.INBOX = [code(1, { from: "system@alibabacloud.com.evil.example", html: "Please enter the code to verify your account. 666666" })];
		await expect(mailedCodeReader({ ...spec, waitMs: 1 }, io)(requestedAt)).rejects.toThrow("did not arrive in time");
		expect(server.sourceFetches).toEqual([]);
		expect(server.loggedOut).toBe(1);
	}, 15_000);

	test("ignores mails from before the request (5 s slack) and after the maximum age, and takes the newest valid code", async () => {
		server.folders.INBOX = [
			code(1, { date: at(-6_000), html: "Please enter the code to verify your account. 100001" }),
			code(2, { date: at(-4_000), html: "Please enter the code to verify your account. 200002" }),
			code(3, { date: at(20_000), html: "Please enter the code to verify your account. 300003" }),
			code(4, { date: at(alibaba.maxAgeMs + 1_000), html: "Please enter the code to verify your account. 400004" }),
			code(5, { date: undefined, html: "Please enter the code to verify your account. 500005" }),
		];
		await expect(mailedCodeReader(spec, io)(requestedAt)).resolves.toBe("300003");
		expect(server.sourceFetches).toEqual([[2, 3]]);
	});

	test("a mail that is the right sender but not a code mail is skipped for an older real one", async () => {
		server.folders.INBOX = [code(1, { date: at(5_000) }), code(2, { date: at(30_000), subject: "Welcome to Alibaba Cloud", html: "<p>Welcome. Ticket 123456</p>" })];
		await expect(mailedCodeReader(spec, io)(requestedAt)).resolves.toBe("346070");
	});

	test("also searches the shared folders, where a code no rule filed lands", async () => {
		server.folders.INBOX = [];
		server.folders.Shared = [code(9)];
		await expect(mailedCodeReader(spec, io)(requestedAt)).resolves.toBe("346070");
		expect(server.locks.map(({ folder, released }) => ({ folder, released }))).toEqual([{ folder: "INBOX", released: true }, { folder: "Shared", released: true }]);
	});

	test("reads a plain-text-only mail", async () => {
		server.folders.INBOX = [code(1, { html: undefined, text: "Dear user: Please enter the code to verify your account. 424242 Note" })];
		await expect(mailedCodeReader(spec, io)(requestedAt)).resolves.toBe("424242");
	});

	test("an empty mailbox waits and then reports the missing code, naming the provider", async () => {
		await expect(mailedCodeReader({ ...spec, waitMs: 1 }, io)(requestedAt)).rejects.toThrow("Alibaba Cloud's verification code did not arrive in time.");
		expect(server.loggedOut).toBe(1);
	}, 15_000);

	test("an aborted signal ends the wait with the abort reason, and any open connection is closed", async () => {
		const preAborted = new AbortController();
		preAborted.abort(new Error("canceled before connect"));
		await expect(mailedCodeReader(spec, io)(requestedAt, preAborted.signal)).rejects.toThrow("canceled before connect");
		expect(server.connected).toBe(0);
		expect(server.searches).toHaveLength(0);

		const midWait = new AbortController();
		server.onSleep = () => { midWait.abort(new Error("canceled by worker")); };
		await expect(mailedCodeReader({ ...spec, waitMs: 5_000 }, io)(requestedAt, midWait.signal)).rejects.toThrow("canceled by worker");
		expect(server.connected).toBe(1);
		expect(server.loggedOut).toBe(1);
	});

	test("without an IMAP mailbox configured it fails before connecting", async () => {
		await expect(mailedCodeReader(spec, { ...io, config: () => undefined })(requestedAt)).rejects.toThrow("requires the IMAP mailbox");
		expect(server.connected).toBe(0);
	});

	test("after the first poll each mailbox is searched for newer UIDs only, and a code arriving later is picked up", async () => {
		server.folders.INBOX = [code(4, { from: "promo@evil.example" })];
		server.folders.Shared = [code(10, { subject: "Welcome", html: "<p>Welcome</p>" })];
		// The code mail lands after the first poll came up empty.
		server.onSleep = (poll) => { if (poll === 2) server.folders.INBOX!.push(code(5, { date: at(20_000), html: "Please enter the code to verify your account. 565656" })); };
		await expect(mailedCodeReader({ ...spec, waitMs: 5_000 }, io)(requestedAt)).resolves.toBe("565656");
		const inbox = server.searches.filter((search) => search.folder === "INBOX").map((search) => search.query);
		expect(inbox).toEqual([{ since: at(-60_000) }, { uid: "5:*" }, { uid: "5:*" }]);
		const shared = server.searches.filter((search) => search.folder === "Shared").map((search) => search.query);
		expect(shared).toEqual([{ since: at(-60_000) }, { uid: "11:*" }]);
		// The first poll downloaded the shared welcome mail (uid 10); it is never fetched again, nor is uid 4 (wrong sender).
		expect(server.sourceFetches).toEqual([[10], [5]]);
	}, 15_000);

	test("the \"n:*\" quirk: the already-read newest UID the server returns is ignored", async () => {
		server.folders.INBOX = [code(7, { from: "promo@evil.example" })];
		await expect(mailedCodeReader({ ...spec, waitMs: 100 }, io)(requestedAt)).rejects.toThrow("did not arrive in time");
		const queries = server.searches.filter((search) => search.folder === "INBOX").map((search) => search.query);
		expect(queries.length).toBeGreaterThan(2);
		expect(Object.keys(queries[0]!)).toEqual(["since"]);
		expect(queries.slice(1).every((query) => query.uid === "8:*")).toBeTrue();
		// The fake server answers [7] to "8:*", as IMAP does; the reader never fetches it again.
		expect(server.sourceFetches).toEqual([]);
	}, 15_000);

	test("a mailbox empty on the first poll is searched from UID 1 afterwards", async () => {
		server.folders.INBOX = [];
		await expect(mailedCodeReader({ ...spec, waitMs: 100 }, io)(requestedAt)).rejects.toThrow("did not arrive in time");
		const queries = server.searches.filter((search) => search.folder === "INBOX").map((search) => search.query);
		expect(Object.keys(queries[0]!)).toEqual(["since"]);
		expect(queries.length).toBeGreaterThan(2);
		expect(queries.slice(1).every((query) => query.uid === "1:*")).toBeTrue();
	}, 15_000);

	/** GNAME's code of 2026-12-06 09:51 UTC, relayed by Hide My Email to its reporter alias, as it reached INBOX (production 2026-12-06). */
	const GNAME_RELAY = "gname_at_gname_net_qx63d5d6x3092w_5f8q0838@icloud.com";
	const GNAME_HME = "p=chrome_hedger.4f@icloud.com; d=; f=samuel.scheit@me.com; r=to; s=gname@gname.net";
	const gnameCode = (uid: number, overrides: Partial<FakeMessage> = {}): FakeMessage => ({
		uid,
		date: at(4_000),
		from: GNAME_RELAY,
		subject: "GNAME: Verify your email address",
		html: "<div> Hello,<br/><br/> Here's your verification code: <strong>752253</strong><br/> This code is valid for 10 minutes.</div>",
		hideMyEmail: [GNAME_HME],
		...overrides,
	});
	const gname: MailedCodeSpec = { ...GNAME_PROVIDER.codeMail, waitMs: 200 };

	test("a code relayed to a Hide My Email alias is read under its original sender, which the relay address spells out", async () => {
		server.folders.Shared = [gnameCode(18681)];
		await expect(mailedCodeReader(gname, io)(requestedAt)).resolves.toBe("752253");
		// The relay field is read with the envelope, before any mail is downloaded.
		expect(server.headerFetches).toEqual([["x-icloud-hme"]]);
		expect(server.sourceFetches).toEqual([[18681]]);
	});

	test("a relayed mail whose relay address does not spell out the named sender is no code: a forged or doubled header names no one", async () => {
		server.folders.Shared = [
			// Another sender's relay address, with GNAME named in the header.
			gnameCode(1, { from: "attacker_at_evil_example_ab12cd34_5678efgh@icloud.com", html: "Here's your verification code: <strong>666666</strong>" }),
			// A sender's own field beside iCloud's, both naming GNAME.
			gnameCode(2, { hideMyEmail: [GNAME_HME, GNAME_HME], html: "Here's your verification code: <strong>777777</strong>" }),
			// No field at all.
			gnameCode(3, { hideMyEmail: [], html: "Here's your verification code: <strong>888888</strong>" }),
		];
		await expect(mailedCodeReader({ ...gname, waitMs: 1 }, io)(requestedAt)).rejects.toThrow("GNAME's verification code did not arrive in time.");
		expect(server.sourceFetches).toEqual([]);
	}, 15_000);

	test("a spec with several sender domains matches any of them", async () => {
		server.folders.INBOX = [code(1, { from: "noreply@mail.other-sender.com", subject: "Verification code", html: "Please enter the code to verify your account. 777777" })];
		await expect(mailedCodeReader({ ...spec, senderDomains: ["alibabacloud.com", "other-sender.com"] }, io)(requestedAt)).resolves.toBe("777777");
	});
});

describe("a code is the answer to one request", () => {
	const requestedAt = new Date("2026-12-06T10:46:00Z");
	const at = (offsetMs: number) => new Date(requestedAt.getTime() + offsetMs);
	const code = (uid: number, value: string, offsetMs: number, messageId?: string): FakeMessage => ({ uid, date: at(offsetMs), from: ALIBABA_FROM, subject: ALIBABA_SUBJECT, html: `Please enter the code to verify your account. ${value}`, ...(messageId ? { messageId } : {}) });
	const spec: MailedCodeSpec = { ...ALIBABA_CLOUD_PROVIDER.codeMail, waitMs: 60 };

	test("a code mail one read took is never another's: the next read takes the newest one left, or waits for its own", async () => {
		server.folders.INBOX = [code(1, "111111", 2_000, "<a@mail>"), code(2, "222222", 4_000, "<b@mail>")];
		await expect(mailedCodeReader(spec, io)(requestedAt)).resolves.toBe("222222");
		await expect(mailedCodeReader(spec, io)(requestedAt)).resolves.toBe("111111");
		await expect(mailedCodeReader(spec, io)(requestedAt)).rejects.toThrow("did not arrive in time");
		// Its own code arriving later is read.
		server.onSleep = () => { server.folders.INBOX!.push(code(3, "333333", 9_000, "<c@mail>")); };
		await expect(mailedCodeReader({ ...spec, waitMs: 5_000 }, io)(requestedAt)).resolves.toBe("333333");
		// The claim names the mail by its Message-ID, under the provider.
		expect(await lockExpiry("mailed-code-used:Alibaba Cloud:<b@mail>")).toBeDefined();
	}, 15_000);

	test("a mail without a Message-ID is claimed by its folder and UID; the same Message-ID in two folders is one mail", async () => {
		server.folders.INBOX = [code(7, "777777", 1_000)];
		server.folders.Shared = [code(8, "888888", 2_000, "<same@mail>")];
		await expect(mailedCodeReader(spec, io)(requestedAt)).resolves.toBe("777777");
		expect(await lockExpiry("mailed-code-used:Alibaba Cloud:INBOX:7")).toBeDefined();
		await expect(mailedCodeReader(spec, io)(requestedAt)).resolves.toBe("888888");
		server.folders.INBOX = [code(9, "888888", 2_000, "<same@mail>")];
		server.folders.Shared = [];
		await expect(mailedCodeReader(spec, io)(requestedAt)).rejects.toThrow("did not arrive in time");
	}, 15_000);

	test("an injected claim decides; a refused claim never returns the code", async () => {
		server.folders.INBOX = [code(1, "111111", 2_000, "<a@mail>"), code(2, "222222", 4_000, "<b@mail>")];
		const asked: string[] = [];
		const reader = mailedCodeReader(spec, { ...io, claim: async (key) => { asked.push(key); return key.endsWith("<a@mail>"); } });
		await expect(reader(requestedAt)).resolves.toBe("111111");
		// Newest first.
		expect(asked).toEqual(["Alibaba Cloud:<b@mail>", "Alibaba Cloud:<a@mail>"]);
	});

	test("an error emitted on the IMAP client during polling reconnects and still reads the verification code", async () => {
		const clients: Array<EventEmitter & { closed: number }> = [];
		const makeClient = (options: unknown) => {
			const base = new FakeImapFlow(options);
			const emitter = Object.assign(new EventEmitter(), {
				closed: 0,
				connect: () => base.connect(),
				logout: () => base.logout(),
				close: () => { emitter.closed += 1; },
				getMailboxLock: (folder: string, lockOptions?: { readOnly?: boolean }) => base.getMailboxLock(folder, lockOptions),
				search: (query: Record<string, unknown>) => base.search(query),
				fetch: (uids: number[], query: { source?: boolean; headers?: string[] }) => base.fetch(uids, query),
			});
			clients.push(emitter);
			return emitter;
		};
		let sleepCount = 0;
		const reader = mailedCodeReader({ ...spec, waitMs: 5_000 }, {
			...io,
			imap: (options) => makeClient(options) as never,
			sleep: async () => {
				sleepCount += 1;
				if (sleepCount === 1) {
					// First connection drops during sleep; the code arrives before the reconnected poll.
					clients[0]!.emit("error", Object.assign(new Error("ETIMEDOUT: connection timed out, read"), { code: "ETIMEDOUT" }));
					server.folders.INBOX = [code(10, "424242", 3_000, "<reconnected@mail>")];
				}
				await new Promise((resolve) => setTimeout(resolve, 1));
			},
		});
		await expect(reader(requestedAt)).resolves.toBe("424242");
		expect(clients).toHaveLength(2);
		expect(clients[0]!.closed).toBeGreaterThanOrEqual(1);
		expect(clients[1]!.closed).toBeGreaterThanOrEqual(1);
	});

	test("a mid-fetch IMAP disconnect does not advance seen past unread UIDs and picks up the code after reconnecting", async () => {
		server.folders.INBOX = [code(25, "919191", 2_000, "<midfetch@mail>")];
		let connects = 0;
		const reader = mailedCodeReader({ ...spec, waitMs: 5_000 }, {
			...io,
			imap: (options) => {
				const attempt = ++connects;
				const base = new FakeImapFlow(options);
				return {
					connect: () => base.connect(),
					logout: () => base.logout(),
					close: () => {},
					getMailboxLock: (folder: string, lockOptions?: { readOnly?: boolean }) => base.getMailboxLock(folder, lockOptions),
					search: (query: Record<string, unknown>) => base.search(query),
					async *fetch(uids: number[], query: { source?: boolean; headers?: string[] }) {
						if (attempt === 1) throw Object.assign(new Error("Connection closed"), { code: "EConnectionClosed" });
						yield* base.fetch(uids, query);
					},
				} as never;
			},
			sleep: async () => { await new Promise((resolve) => setTimeout(resolve, 1)); },
		});
		await expect(reader(requestedAt)).resolves.toBe("919191");
		expect(connects).toBe(2);
	});

	test("a persistent IMAP socket error that never recovers before the deadline rejects with that error", async () => {
		const reader = mailedCodeReader({ ...spec, waitMs: 40 }, {
			...io,
			imap: () => {
				const emitter = new EventEmitter();
				return Object.assign(emitter, {
					connect: async () => {},
					logout: async () => {},
					close: () => {},
					getMailboxLock: async () => ({ release: () => {} }),
					search: async () => [],
					async *fetch() {},
				}) as never;
			},
			sleep: async () => {
				await new Promise((resolve) => setTimeout(resolve, 15));
			},
		});
		// Fail on every connect attempt so the loop retries until deadline and surfaces the last error.
		let attempts = 0;
		const failing = mailedCodeReader({ ...spec, waitMs: 40 }, {
			...io,
			imap: () => ({
				connect: async () => { attempts += 1; throw Object.assign(new Error("ETIMEDOUT: connection timed out, read"), { code: "ETIMEDOUT" }); },
				logout: async () => {},
				close: () => {},
				getMailboxLock: async () => ({ release: () => {} }),
				search: async () => [],
				async *fetch() {},
			}) as never,
			sleep: async () => { await new Promise((resolve) => setTimeout(resolve, 15)); },
		});
		await expect(reader(requestedAt)).rejects.toThrow("did not arrive in time");
		await expect(failing(requestedAt)).rejects.toThrow("ETIMEDOUT: connection timed out, read");
		expect(attempts).toBeGreaterThanOrEqual(2);
	});
});

describe("the code mailbox and the provider's refusal of its code", () => {
	test("one resource per provider and mailbox, however the address is written", () => {
		const gname = codeMailbox(GNAME_PROVIDER.codeMail, " Chrome_Hedger.4F@iCloud.com ");
		expect(gname).toEqual({ key: "mailed-code:GNAME:chrome_hedger.4f@icloud.com", describe: "GNAME's code mailbox chrome_hedger.4f@icloud.com", leaseMs: 15 * 60_000, retryAfterMs: 60_000 });
		expect(codeMailbox({ provider: "Juming" }, "support@phishing.support").key).toBe("mailed-code:Juming:support@phishing.support");
		expect(codeMailbox({ provider: "Eranet" }, "support@phishing.support").key).not.toBe(codeMailbox({ provider: "Juming" }, "support@phishing.support").key);
		// The lease outlives the external job's 10-minute deadline.
		expect(gname.leaseMs).toBeGreaterThan(10 * 60_000);
	});

	test("a refused code is a send that filed nothing, named with the provider's answer; any other answer is not", () => {
		const refusal = codeRefusal({ provider: "Juming" }, "抱歉！邮箱验证码不正确或已失效 (code -1)", /验证码不正确/);
		expect(refusal).toBeInstanceOf(ProviderSubmissionNotSentError);
		expect(refusal?.message).toBe("Juming refused its mailed code, so it filed nothing: 抱歉！邮箱验证码不正确或已失效 (code -1)");
		expect(codeRefusal({ provider: "Juming" }, "请上传举报截图 (code -1)", /验证码不正确/)).toBeUndefined();
	});
});
