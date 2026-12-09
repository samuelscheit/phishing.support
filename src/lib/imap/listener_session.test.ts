import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";

import { MailIngestEntity } from "../db/entities/mail_ingest";
import { useTemporaryDatabase } from "../db/test_helpers";
import type { ProductionErrorInput } from "../monitoring";
import { MailboxListener, type ListenerIo, type MailboxConnection } from "./listener";

useTemporaryDatabase();

const environmentNames = ["SMTP_FROM", "REPLY_DOMAIN"] as const;
const originalEnvironment = Object.fromEntries(environmentNames.map((name) => [name, process.env[name]]));
beforeEach(() => {
	process.env.SMTP_FROM = "Phishing Support <support@phishing.support>";
	process.env.REPLY_DOMAIN = "phishing.support";
});
afterAll(() => {
	for (const name of environmentNames) {
		if (originalEnvironment[name] === undefined) delete process.env[name];
		else process.env[name] = originalEnvironment[name];
	}
});

type Command = { client: number; name: string; range?: string; query?: string[]; dead: boolean };

function connectionError(code: "NoConnection" | "EConnectionClosed") {
	return Object.assign(new Error(code === "NoConnection" ? "Connection not available" : "Connection closed"), { code });
}

/** One IMAP account as imapflow sees it: its clients, every command they sent, and the faults a test injects. */
class FakeImapServer {
	readonly uidValidity = 41;
	readonly messages = new Map<number, { source: Buffer; flags: Set<string>; to: string }>();
	readonly commands: Command[] = [];
	readonly clients: FakeImapClient[] = [];
	/** Connections refused before one is accepted again. */
	refuse = 0;
	/** The next command it matches drops the connection instead of being answered. */
	dropOn: ((command: Command) => boolean) | undefined;
	/** Runs before each message a FETCH returns. */
	beforeMessage: ((uid: number, query: string[]) => void) | undefined;
	/** Custom extra or overridden FETCH responses for testing unsolicited/split/missing-source frames. */
	fetchOverride: ((range: string, query: Record<string, unknown>, client: FakeImapClient) => Array<Record<string, unknown>> | undefined) | undefined;
	/** STORE is answered with NO. */
	refuseStore = false;

	add(uid: number, { seen = false, to = "someone@example.com" } = {}) {
		const source = Buffer.from([
			"From: Sender <sender@example.net>",
			`To: ${to}`,
			`Subject: Mail ${uid}`,
			`Message-ID: <mail-${uid}@example.net>`,
			"Date: Sun, 06 Dec 2026 10:00:00 +0000",
			"",
			"Hello",
		].join("\r\n"));
		this.messages.set(uid, { source, flags: new Set(seen ? ["\\Seen"] : []), to });
	}

	/** New mail: every selected client hears EXISTS. */
	deliver(uid: number) {
		this.add(uid);
		for (const client of this.clients) if (client.usable) client.emit("exists", { path: "phishing.support", count: this.messages.size });
	}

	/** The server ends every open connection. */
	dropAll() {
		for (const client of this.clients) if (client.usable) client.drop();
	}

	seen(uid: number) {
		return this.messages.get(uid)?.flags.has("\\Seen") ?? false;
	}

	ranges(name: string, query?: string) {
		return this.commands.filter((command) => command.name === name && (!query || command.query?.includes(query))).map((command) => command.range);
	}

	resolve(range: string | number): number[] {
		const max = Math.max(0, ...this.messages.keys());
		const uids = new Set<number>();
		for (const part of String(range).split(",")) {
			const [from, to = from] = part.split(":").map((bound) => (bound === "*" ? max : Number(bound)));
			for (let uid = Math.min(from!, to!); uid <= Math.max(from!, to!); uid++) uids.add(uid);
		}
		return [...uids].filter((uid) => this.messages.has(uid)).sort((a, b) => a - b);
	}

	open: NonNullable<ListenerIo["imap"]> = () => {
		const client = new FakeImapClient(this, this.clients.length);
		this.clients.push(client);
		return client as unknown as ReturnType<NonNullable<ListenerIo["imap"]>>;
	};
}

/** The imapflow behaviour the listener depends on, including how a lost connection looks to its caller. */
class FakeImapClient extends EventEmitter {
	usable = false;
	mailbox: false | { path: string; uidValidity: bigint } = false;
	private wakeIdle: (() => void) | undefined;

	constructor(private readonly server: FakeImapServer, readonly id: number) {
		super();
	}

	private command(name: string, range?: string | number, query?: string[]) {
		const command: Command = { client: this.id, name, ...(range === undefined ? {} : { range: String(range) }), ...(query ? { query } : {}), dead: !this.usable };
		this.server.commands.push(command);
		this.wakeIdle?.();
		if (command.dead) throw connectionError("NoConnection");
		if (this.server.dropOn?.(command)) {
			this.server.dropOn = undefined;
			this.drop();
			throw connectionError("NoConnection");
		}
	}

	drop() {
		this.usable = false;
		this.mailbox = false;
		this.wakeIdle?.();
		this.emit("close");
	}

	async connect() {
		if (this.server.refuse > 0) {
			this.server.refuse--;
			throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
		}
		this.usable = true;
	}

	async getMailboxLock(path: string) {
		this.command("SELECT", path);
		this.mailbox = { path, uidValidity: BigInt(this.server.uidValidity) };
		return { path, release() {} };
	}

	async search() {
		this.command("SEARCH");
		return [...this.server.messages.keys()];
	}

	async *fetch(range: string | number, query: Record<string, unknown>) {
		// imapflow answers a FETCH on a closed connection with nothing at all.
		if (!this.mailbox) return;
		const fields = Object.keys(query).filter((field) => query[field]);
		this.command("FETCH", range, fields);
		const custom = this.server.fetchOverride?.(String(range), query, this);
		if (custom) {
			for (const entry of custom) {
				if (!this.usable) throw connectionError("EConnectionClosed");
				yield entry;
			}
			return;
		}
		for (const uid of this.server.resolve(range)) {
			this.server.beforeMessage?.(uid, fields);
			if (!this.usable) throw connectionError("EConnectionClosed");
			const message = this.server.messages.get(uid)!;
			yield {
				uid,
				seq: uid,
				flags: new Set(message.flags),
				...(query.source ? { source: message.source } : {}),
				...(query.envelope ? { envelope: { to: [{ address: message.to }] } } : {}),
			};
		}
	}

	async messageFlagsAdd(range: string | number, flags: string[]) {
		this.command("STORE", range);
		if (this.server.refuseStore) throw Object.assign(new Error("Command failed"), { responseStatus: "NO" });
		for (const uid of this.server.resolve(range)) for (const flag of flags) this.server.messages.get(uid)!.flags.add(flag);
		return true;
	}

	async idle() {
		this.command("IDLE");
		return new Promise<boolean>((resolve) => {
			this.wakeIdle = () => {
				this.wakeIdle = undefined;
				resolve(true);
			};
		});
	}

	close() {
		this.usable = false;
		this.mailbox = false;
		this.wakeIdle?.();
	}
}

const config: MailboxConnection = { host: "imap.test", port: 993, secure: true, user: "owner", pass: "secret", mailbox: "phishing.support", intakeAddress: "report@phishing.support" };

let server: FakeImapServer;
let reports: { category: string; context: unknown }[];
let sleeps: number[];
let listener: MailboxListener;

beforeEach(() => {
	server = new FakeImapServer();
	reports = [];
	sleeps = [];
	listener = new MailboxListener(config, {
		imap: server.open,
		// A real timer turn, so a reconnect loop cannot starve the test.
		sleep: async (ms) => {
			sleeps.push(ms);
			await new Promise((resolve) => setTimeout(resolve, 0));
		},
		report: async (input: ProductionErrorInput) => {
			reports.push({ category: input.category, context: input.context });
		},
	});
});

afterEach(async () => {
	await listener.stop();
});

async function until(condition: () => boolean, what: string) {
	for (let attempt = 0; attempt < 1_000; attempt++) {
		if (condition()) return;
		await new Promise((resolve) => setTimeout(resolve, 2));
	}
	throw new Error(`Timed out waiting until ${what}.`);
}

const allSeen = () => [...server.messages.keys()].every((uid) => server.seen(uid));
const idling = (client: number) => server.commands.at(-1)?.name === "IDLE" && server.commands.at(-1)?.client === client;
const deadCommands = () => server.commands.filter((command) => command.dead);

describe("IMAP listener sessions", () => {
	test("a connection lost while marking mail seen ends the pass: nothing more goes to the dead connection, nothing is reported per message, and the next connection marks it all at once", async () => {
		// Production, 2026-12-06 10:07:29: the connection dropped while the pass
		// marked ~2,900 messages seen one STORE at a time; the loop went on and
		// reported 2,412 "Connection not available" failures within a second.
		for (let uid = 1; uid <= 40; uid++) server.add(uid);
		server.dropOn = (command) => command.name === "STORE";
		listener.start();
		await until(() => allSeen() && idling(1), "the second connection marked every message seen");

		expect(deadCommands()).toEqual([]);
		expect(reports).toEqual([]);
		expect(sleeps).toEqual([2_000]);
		expect(server.commands.filter((command) => command.client === 1 && command.name === "STORE")).toHaveLength(1);
		// Every message was ingested once, by the first connection.
		for (let uid = 1; uid <= 40; uid++) expect(await MailIngestEntity.get({ mailbox: config.mailbox, uidValidity: server.uidValidity, uid })).toMatchObject({ terminal: true, attempts: 1 });
	});

	test("a connection lost while reading mail ends the pass before anything is marked, and the next connection finishes it", async () => {
		for (let uid = 1; uid <= 10; uid++) server.add(uid);
		let dropped = false;
		server.beforeMessage = (uid, query) => {
			if (!dropped && uid === 6 && query.includes("source")) {
				dropped = true;
				server.dropAll();
			}
		};
		listener.start();
		await until(() => allSeen() && idling(1), "the second connection marked every message seen");

		expect(deadCommands()).toEqual([]);
		expect(reports).toEqual([]);
		expect(sleeps).toEqual([2_000]);
		expect(server.commands.filter((command) => command.client === 0 && command.name === "STORE")).toEqual([]);
		// The first connection read UIDs 1-5; the second downloads only the rest.
		expect(server.ranges("FETCH", "source")).toEqual(["1:10", "6:10"]);
		for (let uid = 1; uid <= 10; uid++) expect(await MailIngestEntity.get({ mailbox: config.mailbox, uidValidity: server.uidValidity, uid })).toMatchObject({ terminal: true, attempts: 1 });
	});

	test("a pass downloads only mail it has not read, and marks only mail not yet seen, in one command", async () => {
		// Each pass downloaded every message's source and sent one STORE per
		// message: in production a pass took ~35 minutes (2026-12-06 10:10-10:45),
		// and Google's replies of 10:31-10:35 waited for the next deploy.
		for (let uid = 1; uid <= 30; uid++) {
			server.add(uid, { seen: true });
			await MailIngestEntity.recordTerminal({ mailbox: config.mailbox, uidValidity: server.uidValidity, uid, route: "ignored", reason: "no_report_match" });
		}
		// Read earlier, but its \Seen flag was never set.
		server.add(31);
		await MailIngestEntity.recordTerminal({ mailbox: config.mailbox, uidValidity: server.uidValidity, uid: 31, route: "ignored", reason: "no_report_match" });
		server.add(32);
		listener.start();
		await until(() => allSeen() && idling(0), "the first pass marked UIDs 31 and 32 seen");
		server.deliver(33);
		await until(() => allSeen() && idling(0), "new mail was marked seen");

		expect(server.ranges("FETCH", "source")).toEqual(["32", "33"]);
		expect(server.ranges("STORE")).toEqual(["31:32", "33"]);
		expect(reports).toEqual([]);
		expect(server.clients).toHaveLength(1);
	});

	test("a shared folder downloads and marks only mail addressed to the service; the owner's own mail is left alone", async () => {
		await listener.stop();
		listener = new MailboxListener({ ...config, mailbox: "INBOX", onlyAddressedTo: { domain: "phishing.support", mailboxes: ["chrome_hedger.4f@icloud.com"] } }, { imap: server.open, sleep: async () => {}, report: async () => {} });
		server.add(1, { to: "owner@icloud.com" });
		server.add(2, { to: "abuse-1@phishing.support" });
		server.add(3, { to: "chrome_hedger.4f@icloud.com" });
		listener.start();
		await until(() => server.seen(2) && server.seen(3) && idling(0), "the service's mail was marked seen");

		expect(server.ranges("SEARCH")).toHaveLength(2);
		expect(server.ranges("FETCH", "source")).toEqual(["2:3"]);
		expect(server.ranges("STORE")).toEqual(["2:3"]);
		expect(server.seen(1)).toBe(false);
		expect(await MailIngestEntity.get({ mailbox: "INBOX", uidValidity: server.uidValidity, uid: 1 })).toBeUndefined();
	});

	test("an outage is retried with growing backoff and reported once; a healthy session resets the backoff", async () => {
		server.add(1);
		server.refuse = 10;
		listener.start();
		await until(() => allSeen() && idling(10), "the eleventh connection marked the message seen");

		expect(sleeps).toEqual([2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 256_000, 300_000, 300_000]);
		expect(reports).toEqual([{ category: "connection_lost", context: { mailbox: config.mailbox, attempts: 5 } }]);

		server.dropAll();
		await until(() => idling(11), "the listener reconnected after the server dropped it");
		expect(sleeps.at(-1)).toBe(2_000);
		expect(reports).toHaveLength(1);
		expect(deadCommands()).toEqual([]);
	});

	test("a server that refuses to mark mail seen is reported once per pass, and the session goes on", async () => {
		for (let uid = 1; uid <= 5; uid++) server.add(uid);
		server.refuseStore = true;
		listener.start();
		await until(() => idling(0), "the pass ended");

		expect(server.ranges("STORE")).toEqual(["1:5"]);
		expect(reports).toEqual([{ category: "mark_seen_failed", context: { mailbox: config.mailbox, messages: 5 } }]);
		expect(server.clients).toHaveLength(1);
	});

	test("stopping the listener during a pass ends it without a report", async () => {
		for (let uid = 1; uid <= 5; uid++) server.add(uid);
		let stopping: Promise<void> | undefined;
		server.beforeMessage = (uid, query) => {
			if (uid === 3 && query.includes("source")) stopping ??= listener.stop();
		};
		listener.start();
		await until(() => stopping !== undefined, "the listener was stopped");
		await stopping;

		expect(reports).toEqual([]);
		expect(sleeps).toEqual([]);
		expect(server.clients).toHaveLength(1);
		expect(deadCommands()).toEqual([]);
	});

	test("a socket error emitted during IDLE does not throw an uncaught error and reconnects cleanly", async () => {
		// Issue #37: ImapFlow emits `error` on established sockets (e.g. ETIMEDOUT
		// during IDLE); without an error listener it crashed the server process.
		server.add(1);
		listener.start();
		await until(() => allSeen() && idling(0), "initial pass finished and entered IDLE");

		const client = server.clients[0]!;
		client.usable = false;
		client.mailbox = false;
		client.emit("error", Object.assign(new Error("ETIMEDOUT: connection timed out, read"), { code: "ETIMEDOUT" }));
		client.close();

		await until(() => idling(1), "listener reconnected after socket error");
		expect(sleeps).toEqual([2_000]);
		expect(reports).toEqual([]);
	});

	test("unsolicited and split FETCH responses without source are ignored or merged instead of reporting message_retry", async () => {
		// Issue #44: unsolicited FLAGS FETCHes or split FLAGS/BODY[] responses during
		// a range FETCH must not trigger spurious message_retry reports.
		server.add(10, { seen: true });
		await MailIngestEntity.recordTerminal({ mailbox: config.mailbox, uidValidity: server.uidValidity, uid: 10, route: "ignored", reason: "no_report_match" });
		server.add(11);
		server.add(12);
		server.add(13);

		let singleRefetches = 0;
		server.fetchOverride = (range, query) => {
			if (!query.source) return undefined;
			if (range === "11:13") {
				return [
					// Unsolicited FLAGS update for an already-handled message outside pending set.
					{ uid: 10, seq: 10, flags: new Set(["\\Seen"]) },
					// Split response for UID 11: metadata first, source second.
					{ uid: 11, seq: 11, flags: new Set() },
					{ uid: 11, seq: 11, source: server.messages.get(11)!.source },
					// Sourceless unsolicited FLAGS update for UID 12 only in batch fetch; single refetch supplies source.
					{ uid: 12, seq: 12, flags: new Set() },
					// UID 13 gets a sourceless update and is then expunged before refetch.
					{ uid: 13, seq: 13, flags: new Set() },
				];
			}
			singleRefetches += 1;
			if (range === "12") return [{ uid: 12, seq: 12, flags: new Set(), source: server.messages.get(12)!.source }];
			if (range === "13") return [];
			return undefined;
		};

		listener.start();
		await until(() => server.seen(11) && server.seen(12) && idling(0), "split and refetched messages were ingested and marked seen");
		expect(singleRefetches).toBe(2);
		expect(reports).toEqual([]);
		expect(await MailIngestEntity.get({ mailbox: config.mailbox, uidValidity: server.uidValidity, uid: 11 })).toMatchObject({ terminal: true, attempts: 1 });
		expect(await MailIngestEntity.get({ mailbox: config.mailbox, uidValidity: server.uidValidity, uid: 12 })).toMatchObject({ terminal: true, attempts: 1 });
		expect(await MailIngestEntity.get({ mailbox: config.mailbox, uidValidity: server.uidValidity, uid: 13 })).toBeUndefined();
	});

	test("a message that still lacks RFC 5322 source on a single-UID refetch still reports message_retry once", async () => {
		server.add(20);
		server.fetchOverride = (range, query) => {
			if (!query.source) return undefined;
			return [{ uid: 20, seq: 20, flags: new Set() }];
		};
		listener.start();
		await until(() => idling(0), "pass completed");
		expect(reports).toEqual([{ category: "message_retry", context: { mailbox: config.mailbox, uid: 20 } }]);
		expect(await MailIngestEntity.get({ mailbox: config.mailbox, uidValidity: server.uidValidity, uid: 20 })).toMatchObject({ terminal: false, attempts: 1 });
	});
});
