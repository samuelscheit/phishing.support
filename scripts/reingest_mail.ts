/**
 * Ingest IMAP messages again that the ledger ended as ignored, after a
 * release taught ingestion to match them (for example NameSilo's results,
 * matched by the domain they name). Idempotent: only a terminal `ignored`
 * row with one of the given reasons is reopened; a message that still
 * matches nothing gets its old ledger row back.
 *
 * Run inside the app container:
 *   docker exec -w /app <container> bun scripts/reingest_mail.ts --mailbox phishing.support [--reason no_report_match] <uid>...
 */
import { parseArgs } from "node:util";
import { ImapFlow, type FetchMessageObject } from "imapflow";

import { imapConfig } from "../src/lib/mail/config";
import { MailIngestEntity } from "../src/lib/db/entities/mail_ingest";
import { ingestFetchedMail } from "../src/lib/imap/ingest";

const { values, positionals } = parseArgs({
	args: Bun.argv.slice(2),
	options: { mailbox: { type: "string" }, reason: { type: "string", multiple: true } },
	allowPositionals: true,
});
const uids = positionals.map(Number);
if (!values.mailbox || uids.length === 0 || uids.some((uid) => !Number.isSafeInteger(uid) || uid <= 0)) {
	throw new Error("Usage: bun scripts/reingest_mail.ts --mailbox <folder> [--reason <ledger reason>]... <uid>...");
}
const mailbox = values.mailbox;
const reasons = values.reason?.length ? values.reason : ["no_report_match"];
const config = imapConfig();
if (!config) throw new Error("IMAP is not configured (IMAP_HOST, IMAP_USER, IMAP_PASS, IMAP_MAILBOXES, IMAP_LISTEN_ADDRESS).");

const client = new ImapFlow({ host: config.host, port: config.port, secure: config.secure, auth: { user: config.user, pass: config.pass }, logger: false });
await client.connect();
try {
	const lock = await client.getMailboxLock(mailbox, { readOnly: true });
	try {
		const uidValidity = Number(typeof client.mailbox === "object" && client.mailbox ? client.mailbox.uidValidity ?? 0 : 0);
		if (!Number.isSafeInteger(uidValidity) || uidValidity <= 0) throw new Error("IMAP mailbox did not expose a valid UIDVALIDITY.");
		// IMAPFlow forbids other commands inside its fetch iterator: fetch first, then ingest.
		const messages: FetchMessageObject[] = [];
		for await (const message of client.fetch(uids.join(","), { uid: true, source: true, flags: true, envelope: true }, { uid: true })) messages.push(message);
		for (const uid of uids) {
			const message = messages.find((candidate) => candidate.uid === uid);
			if (!message) {
				console.log(JSON.stringify({ uid, result: "not_in_mailbox" }));
				continue;
			}
			const key = { mailbox, uidValidity, uid };
			const reopened = await MailIngestEntity.reopenIgnored({ ...key, reasons });
			if (!reopened) {
				const current = await MailIngestEntity.get(key);
				console.log(JSON.stringify({ uid, result: "kept", route: current?.route ?? null, reason: current?.reason ?? null }));
				continue;
			}
			const result = await ingestFetchedMail(message, { mailbox, uidValidity, intakeAddress: config.intakeAddress });
			if (!(await MailIngestEntity.get(key))) {
				// Skipped without a ledger row (already-read intake mail): keep the earlier decision.
				await MailIngestEntity.recordTerminal({ ...key, ...(reopened.messageId ? { messageId: reopened.messageId } : {}), route: "ignored", ...(reopened.reason ? { reason: reopened.reason } : {}) });
			}
			console.log(JSON.stringify({ uid, result: "reingested", ...result, ...("messageId" in result && result.messageId !== undefined ? { messageId: result.messageId.toString() } : {}) }));
		}
	} finally {
		lock.release();
	}
} finally {
	await client.logout();
}
