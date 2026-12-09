import { ImapFlow, type FetchMessageObject, type ImapFlowOptions } from "imapflow";

import { providerReporterMailboxes } from "../abuse/providers";
import { MailIngestEntity } from "../db/entities/mail_ingest";
import { imapConfig, replyDomain, type ImapConfig } from "../mail/config";
import { reportProductionError } from "../monitoring";
import { errorText } from "../util/error_text";
import { sleep as realSleep, type Sleep } from "../util/sleep";
import { ingestFetchedMail } from "./ingest";
import { isSeen } from "./rfc";

/** The first wait before reconnecting; it doubles with each failed session up to `MAX_RECONNECT_MS`. */
const RECONNECT_MS = 2_000;
const MAX_RECONNECT_MS = 5 * 60_000;
/** Failed sessions in a row after which the outage is reported, once: a single drop is routine. */
const REPORT_OUTAGE_AFTER = 5;
/** Longest UID set in one command, well within the 8,192-octet line servers accept (RFC 7162 §4). */
const MAX_UID_SET_LENGTH = 4_000;

type ImapClient = Pick<ImapFlow, "connect" | "getMailboxLock" | "search" | "fetch" | "messageFlagsAdd" | "idle" | "close" | "on" | "off" | "mailbox" | "usable">;

export type ListenerIo = {
	imap?: (options: ImapFlowOptions) => ImapClient;
	sleep?: Sleep;
	report?: typeof reportProductionError;
};

/** Who mail read from a folder shared with the owner's own mail must be addressed to. */
export type SharedFolderRecipients = {
	/** The service's domain: any mailbox at it. */
	domain: string;
	/** The deployment's own mailboxes elsewhere that providers mail (a Hide My Email alias), exactly. */
	mailboxes: readonly string[];
};

export type MailboxConnection = Omit<ImapConfig, "mailboxes" | "sharedMailboxes"> & {
	mailbox: string;
	/** For a folder shared with the owner's own mail: the only recipients whose mail is read from it. */
	onlyAddressedTo?: SharedFolderRecipients;
};

/** Whether the message's To or Cc names a mailbox at the service's domain or one of its own mailboxes elsewhere. */
export function addressedTo(envelope: FetchMessageObject["envelope"], recipients: SharedFolderRecipients): boolean {
	const mailboxes = new Set(recipients.mailboxes.map((mailbox) => mailbox.toLowerCase()));
	return [...(envelope?.to ?? []), ...(envelope?.cc ?? [])].some((recipient) => {
		const address = recipient.address?.trim().toLowerCase();
		return Boolean(address && (address.endsWith(`@${recipients.domain}`) || mailboxes.has(address)));
	});
}

/**
 * The server-side searches that find a shared folder's candidates: iCloud
 * matches only whole tokens, so a TO search on the bare domain finds nothing
 * and TEXT does; a whole mailbox it finds either way (TEXT, so one query
 * shape serves both).
 */
export function sharedFolderSearches(recipients: SharedFolderRecipients): { text: string }[] {
	return [...new Set([recipients.domain, ...recipients.mailboxes])].map((text) => ({ text }));
}

/** UIDs as IMAP sequence sets ("2:40,42"), split so no command line grows past `MAX_UID_SET_LENGTH`. */
export function uidSets(uids: Iterable<number>): string[] {
	const sorted = [...new Set(uids)].sort((a, b) => a - b);
	const sets: string[] = [];
	let set = "";
	for (let start = 0; start < sorted.length; ) {
		let end = start;
		while (end + 1 < sorted.length && sorted[end + 1] === sorted[end]! + 1) end++;
		const run = start === end ? `${sorted[start]}` : `${sorted[start]}:${sorted[end]}`;
		if (set && set.length + 1 + run.length > MAX_UID_SET_LENGTH) {
			sets.push(set);
			set = run;
		} else set = set ? `${set},${run}` : run;
		start = end + 1;
	}
	if (set) sets.push(set);
	return sets;
}

/**
 * imapflow answers a FETCH on a closed connection with no messages rather
 * than an error, so a pass checks the connection after reading (mail it did
 * not see must not look read), and nothing is sent once it is gone.
 */
function requireConnection(client: ImapClient): void {
	if (!client.usable) throw Object.assign(new Error("IMAP connection lost."), { code: "NoConnection" });
}

/**
 * Watches one folder: IMAP IDLE observes only the selected mailbox. The client
 * only fetches and marks messages. Routing, parsing, persistence, and
 * idempotency live in `ingest.ts` so they run against deterministic RFC 5322
 * fixtures in tests.
 *
 * A lost connection ends the session at once: nothing more is sent on it, it
 * is logged once, and the listener reconnects with a growing backoff. An
 * outage that outlasts `REPORT_OUTAGE_AFTER` sessions is reported once.
 */
export class MailboxListener {
	private stopped = true;
	private loopPromise: Promise<void> | undefined;
	private activeClient: ImapClient | undefined;
	private readonly openImap: (options: ImapFlowOptions) => ImapClient;
	private readonly sleep: Sleep;
	private readonly report: typeof reportProductionError;

	constructor(private readonly config: MailboxConnection, io: ListenerIo = {}) {
		this.openImap = io.imap ?? ((options) => new ImapFlow(options));
		this.sleep = io.sleep ?? realSleep;
		this.report = io.report ?? reportProductionError;
	}

	start(): void {
		if (!this.stopped) return;
		this.stopped = false;
		this.loopPromise = this.runLoop();
	}

	async stop(): Promise<void> {
		this.stopped = true;
		this.activeClient?.close();
		await this.loopPromise;
		this.loopPromise = undefined;
	}

	private async runLoop(): Promise<void> {
		// Sessions that failed in a row; one that completes its first pass resets it.
		let failures = 0;
		while (!this.stopped) {
			const client = this.openImap({
				host: this.config.host,
				port: this.config.port,
				secure: this.config.secure,
				auth: { user: this.config.user, pass: this.config.pass },
				// This loop owns idle()/fetch. IMAPFlow auto-IDLE would make idle()
				// return immediately and busy-loop.
				disableAutoIdle: true,
				logger: false,
			});
			this.activeClient = client;
			let socketError: unknown;
			const onError = (error: unknown) => {
				socketError ??= error;
				client.close();
			};
			// ImapFlow emits `error` on the client when an established socket fails
			// (e.g. ETIMEDOUT during IDLE); without a listener Node/Bun turns it into
			// a fatal uncaughtException.
			client.on("error", onError);
			let delay: number | undefined;
			try {
				await this.session(client, () => {
					failures = 0;
				}, () => socketError);
			} catch (error) {
				if (!this.stopped) {
					const cause = !client.usable && socketError && errorText(error) === "IMAP connection lost." ? socketError : error;
					failures++;
					delay = Math.min(RECONNECT_MS * 2 ** (failures - 1), MAX_RECONNECT_MS);
					const mailbox = this.config.mailbox;
					if (client.usable) {
						console.error(`IMAP session for ${mailbox} failed; reconnecting in ${delay / 1000}s:`, cause);
						void this.report({ source: "imap", category: "session_error", error: cause, context: { mailbox } });
					} else {
						console.warn(`IMAP connection for ${mailbox} lost (${errorText(cause)}); reconnecting in ${delay / 1000}s.`);
						if (failures === REPORT_OUTAGE_AFTER) void this.report({ source: "imap", category: "connection_lost", error: cause, context: { mailbox, attempts: failures } });
					}
				}
			} finally {
				client.off("error", onError);
				this.activeClient = undefined;
				client.close();
			}
			if (delay !== undefined) await this.sleep(delay);
		}
	}

	/** One connection: select the folder, read it, then wait in IDLE for new mail until the connection or the listener ends. */
	private async session(client: ImapClient, onHealthy: () => void, getSocketError: () => unknown): Promise<void> {
		await client.connect();
		const lock = await client.getMailboxLock(this.config.mailbox);
		try {
			const uidValidity = Number(typeof client.mailbox === "object" && client.mailbox ? client.mailbox.uidValidity ?? 0 : 0);
			if (!Number.isSafeInteger(uidValidity) || uidValidity <= 0) throw new Error("IMAP mailbox did not expose a valid UIDVALIDITY.");

			let requested = false;
			let processing: Promise<void> | undefined;
			let failure: unknown;
			const requestProcessing = () => {
				requested = true;
				processing ??= (async () => {
					while (requested && !this.stopped) {
						requested = false;
						await this.pass(client, uidValidity);
					}
				})().finally(() => {
					processing = undefined;
				});
				return processing;
			};
			// IDLE delivers EXISTS as an event without ending idle(). A pass's
			// first command breaks IDLE, so new mail is processed promptly and
			// serially; a failed pass ends the session below.
			const onExists = () => {
				void requestProcessing().catch((error) => {
					failure ??= error;
				});
			};
			// Subscribe before the initial scan so mail arriving during it is not missed.
			client.on("exists", onExists);
			try {
				await requestProcessing();
				onHealthy();
				while (!this.stopped) {
					if (processing) await processing;
					if (failure) throw failure;
					const socketError = getSocketError();
					if (socketError) throw socketError;
					requireConnection(client);
					await client.idle();
				}
			} finally {
				client.off("exists", onExists);
				await processing?.catch(() => undefined);
			}
		} finally {
			lock.release();
		}
	}

	/**
	 * Read the folder's new mail and mark what is handled seen. UID 1:* is
	 * deliberate: a provider reply may already be marked read. Only flags are
	 * read for every message; the source is downloaded only for messages the
	 * ledger has not handled yet, and \Seen is set, in one command, only on
	 * handled messages that lack it. IMAPFlow forbids commands inside its fetch
	 * iterator, so flags wait for the end of the read.
	 *
	 * A shared folder is searched on the server for our domain and our own
	 * mailboxes elsewhere first (`sharedFolderSearches`), and only mail
	 * addressed to them is read: the owner's own mail is never downloaded.
	 */
	private async pass(client: ImapClient, uidValidity: number): Promise<void> {
		const { mailbox, onlyAddressedTo: recipients, intakeAddress } = this.config;
		let ranges = ["1:*"];
		if (recipients) {
			const matches = new Set<number>();
			for (const query of sharedFolderSearches(recipients)) for (const uid of (await client.search(query, { uid: true })) || []) matches.add(uid);
			requireConnection(client);
			if (matches.size === 0) return;
			ranges = uidSets(matches);
		}

		const candidates: number[] = [];
		const unseen = new Set<number>();
		for (const range of ranges) {
			for await (const message of client.fetch(range, { uid: true, flags: true, envelope: Boolean(recipients) }, { uid: true })) {
				if (!message.uid || (recipients && !addressedTo(message.envelope, recipients))) continue;
				candidates.push(message.uid);
				if (!isSeen(message.flags)) unseen.add(message.uid);
			}
		}
		requireConnection(client);

		const handled = await MailIngestEntity.terminalUids({ mailbox, uidValidity });
		const markSeen = candidates.filter((uid) => handled.has(uid) && unseen.has(uid));
		const pending = new Set(candidates.filter((uid) => !handled.has(uid)));
		const ingest = async (message: FetchMessageObject) => {
			const result = await ingestFetchedMail(message, { mailbox, uidValidity, intakeAddress });
			if (result.disposition === "terminal") {
				if (!isSeen(message.flags)) markSeen.push(message.uid);
			} else if (result.disposition === "retry") {
				console.error(`IMAP message ${message.uid} will be retried: ${result.reason}`);
				void this.report({ source: "imap", category: "message_retry", error: result.reason, context: { mailbox, uid: message.uid } });
			}
		};
		const mergeMessage = (earlier: FetchMessageObject | undefined, next: FetchMessageObject): FetchMessageObject => earlier
			? {
				...earlier,
				...next,
				flags: next.flags ?? earlier.flags,
				envelope: next.envelope ?? earlier.envelope,
				internalDate: next.internalDate ?? earlier.internalDate,
				source: next.source?.byteLength ? next.source : earlier.source,
			}
			: next;

		const missingSource = new Map<number, FetchMessageObject>();
		const receivedSource = new Set<number>();
		const sourceQuery = { uid: true, source: true, flags: true, envelope: true, internalDate: true };
		for (const range of uidSets(pending)) {
			for await (const message of client.fetch(range, sourceQuery, { uid: true })) {
				if (!message.uid || !pending.has(message.uid)) continue;
				const merged = mergeMessage(missingSource.get(message.uid), message);
				if (!merged.source?.byteLength) {
					if (!receivedSource.has(message.uid)) missingSource.set(message.uid, merged);
					continue;
				}
				missingSource.delete(message.uid);
				receivedSource.add(message.uid);
				await ingest(merged);
			}
		}
		requireConnection(client);

		// A server may send unsolicited FETCH updates (e.g. FLAGS) or split FLAGS and
		// BODY[] across untagged FETCH responses. Re-fetch each UID still lacking source
		// once on the live connection so split/racing updates settle cleanly and expunged
		// messages do not spuriously report retries.
		for (const [uid, partial] of missingSource) {
			let fetched: FetchMessageObject | undefined;
			for await (const message of client.fetch(String(uid), sourceQuery, { uid: true })) {
				if (message.uid !== uid) continue;
				fetched = mergeMessage(fetched, message);
				if (fetched.source?.byteLength) break;
			}
			requireConnection(client);
			if (!fetched) continue;
			await ingest(mergeMessage(partial, fetched));
		}

		try {
			for (const range of uidSets(markSeen)) await client.messageFlagsAdd(range, ["\\Seen"], { uid: true });
		} catch (error) {
			// A lost connection ends the session; the next pass marks these again.
			if (!client.usable) throw error;
			console.error(`Failed to mark ${markSeen.length} IMAP messages in ${mailbox} as seen:`, error);
			void this.report({ source: "imap", category: "mark_seen_failed", error, context: { mailbox, messages: markSeen.length } });
		}
	}
}

let listeners: MailboxListener[] = [];

/** Start one listener per configured folder when IMAP is configured; returns whether they started. */
export function startMailboxListener(): boolean {
	const config = imapConfig();
	if (!config) return false;
	if (listeners.length === 0) {
		const { mailboxes, sharedMailboxes, ...connection } = config;
		const recipients: SharedFolderRecipients = { domain: replyDomain(), mailboxes: providerReporterMailboxes() };
		listeners = [
			...mailboxes.map((mailbox) => new MailboxListener({ ...connection, mailbox })),
			...sharedMailboxes.map((mailbox) => new MailboxListener({ ...connection, mailbox, onlyAddressedTo: recipients })),
		];
	}
	for (const listener of listeners) listener.start();
	return true;
}

export async function stopMailboxListener(): Promise<void> {
	await Promise.all(listeners.map((listener) => listener.stop()));
	listeners = [];
}
