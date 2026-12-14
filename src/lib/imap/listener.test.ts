import { afterEach, describe, expect, test } from "bun:test";

import { imapConfig } from "../mail/config";
import { addressedTo, sharedFolderSearches, uidSets } from "./listener";

const names = ["IMAP_HOST", "IMAP_USER", "IMAP_PASS", "IMAP_MAILBOXES", "IMAP_SHARED_MAILBOXES", "IMAP_LISTEN_ADDRESS", "REPLY_DOMAIN"] as const;
const original = Object.fromEntries(names.map((name) => [name, process.env[name]]));
afterEach(() => {
	for (const name of names) {
		if (original[name] === undefined) delete process.env[name];
		else process.env[name] = original[name];
	}
});

describe("UID sets", () => {
	test("consecutive UIDs collapse into ranges, in order and without duplicates", () => {
		expect(uidSets([])).toEqual([]);
		expect(uidSets([7])).toEqual(["7"]);
		expect(uidSets([5, 3, 4, 9, 4, 1, 10])).toEqual(["1,3:5,9:10"]);
	});

	test("a long set is split so no command line exceeds 4,000 characters, and no UID is lost", () => {
		const scattered = Array.from({ length: 2_000 }, (_, index) => 2 * index + 1);
		const sets = uidSets(scattered);
		expect(sets.length).toBeGreaterThan(1);
		for (const set of sets) expect(set.length).toBeLessThanOrEqual(4_000);
		expect(sets.join(",").split(",").map(Number)).toEqual(scattered);
	});
});

describe("shared mailboxes", () => {
	const service = { domain: "phishing.support", mailboxes: [] };
	const withAlias = { domain: "phishing.support", mailboxes: ["chrome_hedger.4f@icloud.com"] };

	test("only mail whose To or Cc names a mailbox at the service domain is read from a shared folder", () => {
		// Discord's helpdesk answered a report's reply address; iCloud left it in the Inbox.
		expect(addressedTo({ to: [{ name: "", address: "Abuse-7de6b675d2fdc6bf155b8dad3d8ee693430eec5ba501158f@phishing.support" }] }, service)).toBe(true);
		expect(addressedTo({ to: [{ address: "me@icloud.com" }], cc: [{ address: "abuse-1@phishing.support" }] }, service)).toBe(true);
		// The owner's own mail, or a look-alike domain, is never read.
		expect(addressedTo({ to: [{ address: "me@icloud.com" }] }, service)).toBe(false);
		expect(addressedTo({ to: [{ address: "x@notphishing.support" }, { address: "y@phishing.support.evil.example" }] }, service)).toBe(false);
		expect(addressedTo({ to: [{ name: "phishing.support" }] }, service)).toBe(false);
		expect(addressedTo(undefined, service)).toBe(false);
	});

	test("mail to a provider's reporter alias is read from a shared folder too, by its exact address only", () => {
		// GNAME's mail to the Hide My Email alias, as its envelope read in production (2026-12-06).
		expect(addressedTo({ to: [{ name: "Hide My Email", address: "chrome_hedger.4f@icloud.com" }] }, withAlias)).toBe(true);
		expect(addressedTo({ to: [{ address: "me@icloud.com" }], cc: [{ address: " Chrome_Hedger.4F@iCloud.com " }] }, withAlias)).toBe(true);
		expect(addressedTo({ to: [{ address: "x@phishing.support" }] }, withAlias)).toBe(true);
		// Another alias or address of the owner at the same provider stays the owner's.
		for (const address of ["chrome_hedger.4f.x@icloud.com", "x.chrome_hedger.4f@icloud.com", "me@icloud.com", "chrome_hedger.4f@icloud.com.evil.example"]) {
			expect(addressedTo({ to: [{ address }] }, withAlias)).toBe(false);
		}
		// Without a configured alias, nothing at iCloud is read.
		expect(addressedTo({ to: [{ address: "chrome_hedger.4f@icloud.com" }] }, service)).toBe(false);
	});

	test("the server is searched once for the domain and once for each alias, never twice for the same text", () => {
		expect(sharedFolderSearches(service)).toEqual([{ text: "phishing.support" }]);
		expect(sharedFolderSearches(withAlias)).toEqual([{ text: "phishing.support" }, { text: "chrome_hedger.4f@icloud.com" }]);
		expect(sharedFolderSearches({ domain: "phishing.support", mailboxes: ["a@icloud.com", "a@icloud.com"] })).toEqual([{ text: "phishing.support" }, { text: "a@icloud.com" }]);
	});

	test("shared folders are configured apart from the service's own, never twice", () => {
		Object.assign(process.env, {
			IMAP_HOST: "imap.mail.me.com",
			IMAP_USER: "owner",
			IMAP_PASS: "secret",
			IMAP_MAILBOXES: "phishing.support",
			IMAP_SHARED_MAILBOXES: "INBOX, Junk, phishing.support,INBOX",
			IMAP_LISTEN_ADDRESS: "report@phishing.support",
			REPLY_DOMAIN: "phishing.support",
		});
		expect(imapConfig()).toMatchObject({ mailboxes: ["phishing.support"], sharedMailboxes: ["INBOX", "Junk"] });
		delete process.env.IMAP_SHARED_MAILBOXES;
		expect(imapConfig()).toMatchObject({ sharedMailboxes: [] });
	});
});
