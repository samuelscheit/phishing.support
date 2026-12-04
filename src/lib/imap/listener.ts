import { ImapFlow, type FetchMessageObject } from "imapflow";

import { imapConfig, replyDomain, type ImapConfig } from "../mail/config";
import { reportProductionError } from "../monitoring";
import { ingestFetchedMail } from "./ingest";
import { sleep } from "../util/sleep";

function noConnection(error: unknown): boolean {
	return Boolean(error && typeof error === "object" && "code" in error && (error as { code?: string }).code === "NoConnection");
}

type MailboxConnection = Omit<ImapConfig, "mailboxes" | "sharedMailboxes"> & {
	mailbox: string;
	/** For a folder shared with the owner's own mail: the only domain whose mail is read from it. */
	onlyAddressedTo?: string;
};

/** Whether the message's To or Cc names a mailbox at `domain`. */
export function addressedTo(envelope: FetchMessageObject["envelope"], domain: string): boolean {
	return [...(envelope?.to ?? []), ...(envelope?.cc ?? [])].some((recipient) => recipient.address?.trim().toLowerCase().endsWith(`@${domain}`));
}

/**
 * Watches one folder: IMAP IDLE observes only the selected mailbox. The client
 * only fetches and marks messages. Routing, parsing, persistence, and
 * idempotency live in `ingest.ts` so they run against deterministic RFC 5322
 * fixtures in tests.
 */
class MailboxListener {
	private stopped = true;
	private loopPromise: Promise<void> | undefined;
	private activeClient: ImapFlow | undefined;

	constructor(private readonly config: MailboxConnection) {}

	start(): void {
		if (!this.stopped) return;
		this.stopped = false;
		this.loopPromise = this.runLoop();
	}

	async stop(): Promise<void> {
		this.stopped = true;
		try {
			await this.activeClient?.close();
		} catch {
			// The connection may already be closed during shutdown.
		}
		await this.loopPromise;
		this.loopPromise = undefined;
	}

	private async runLoop(): Promise<void> {
		while (!this.stopped) {
			const client = new ImapFlow({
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
			try {
				await client.connect();
				const lock = await client.getMailboxLock(this.config.mailbox);
				try {
					const uidValidity = Number(typeof client.mailbox === "object" && client.mailbox ? client.mailbox.uidValidity ?? 0 : 0);
					if (!Number.isSafeInteger(uidValidity) || uidValidity <= 0) throw new Error("IMAP mailbox did not expose a valid UIDVALIDITY.");
					const processMailbox = async () => {
						// UID 1:* is deliberate: a provider reply may already be marked
						// read. The terminal ledger makes the scan idempotent. IMAPFlow
						// forbids commands inside its fetch iterator, so flags wait.
						// A shared folder is searched on the server for our domain first
						// (iCloud matches only whole tokens, so a TO search on the bare
						// domain finds nothing; TEXT does). Only the envelopes of those
						// matches are read, and only mail addressed to the domain is
						// downloaded: the owner's own mail is never fetched.
						const domain = this.config.onlyAddressedTo;
						let uids: number[] | undefined;
						if (domain) {
							const matches = await client.search({ text: domain }, { uid: true });
							if (!matches || matches.length === 0) return;
							uids = [];
							for await (const candidate of client.fetch(matches.join(","), { uid: true, envelope: true }, { uid: true })) {
								if (candidate.uid && addressedTo(candidate.envelope, domain)) uids.push(candidate.uid);
							}
							if (uids.length === 0) return;
						}
						const seen = new Set<number>();
						for await (const fetched of client.fetch(uids ? uids.join(",") : "1:*", { uid: true, source: true, flags: true, envelope: true, internalDate: true }, uids ? { uid: true } : undefined)) {
							const message = fetched as FetchMessageObject;
							if (!message.uid) continue;
							const result = await ingestFetchedMail(message, { mailbox: this.config.mailbox, uidValidity, intakeAddress: this.config.intakeAddress });
							if (result.disposition === "terminal") seen.add(message.uid);
							else if (result.disposition === "retry") {
								console.error(`IMAP message ${message.uid} will be retried: ${result.reason}`);
								void reportProductionError({
									source: "imap",
									category: "message_retry",
									error: result.reason,
									context: { mailbox: this.config.mailbox, uid: message.uid },
								});
							}
						}
						for (const uid of seen) {
							try {
								await client.messageFlagsAdd(uid, ["\\Seen"], { uid: true });
							} catch (error) {
								console.error(`Failed to mark IMAP UID ${uid} as seen:`, error);
								void reportProductionError({
									source: "imap",
									category: "mark_seen_failed",
									error,
									context: { mailbox: this.config.mailbox, uid },
								});
							}
						}
					};

					let requested = false;
					let processing: Promise<void> | undefined;
					const requestProcessing = () => {
						requested = true;
						processing ??= (async () => {
							while (requested && !this.stopped) {
								requested = false;
								await processMailbox();
							}
						})().finally(() => {
							processing = undefined;
						});
						return processing;
					};
					// IDLE delivers EXISTS as an event without ending idle(). Starting
					// a FETCH breaks IDLE, so new mail is processed promptly and serially.
					const onExists = () => {
						void requestProcessing().catch((error) => {
							if (!this.stopped) {
								console.error("IMAP processing failed:", error);
								void reportProductionError({
									source: "imap",
									category: "processing_failed",
									error,
									context: { mailbox: this.config.mailbox },
								});
							}
						});
					};
					// Subscribe before the initial scan so mail arriving during it is not missed.
					client.on("exists", onExists);
					try {
						await requestProcessing();
						while (!this.stopped) {
							if (processing) await processing;
							await client.idle();
						}
					} finally {
						client.off("exists", onExists);
						await processing;
					}
				} finally {
					lock.release();
				}
			} catch (error) {
				if (!this.stopped && !noConnection(error)) {
					console.error("IMAP listener session error:", error);
					void reportProductionError({
						source: "imap",
						category: "session_error",
						error,
						context: { mailbox: this.config.mailbox },
					});
				}
				if (!this.stopped) await sleep(2_000);
			} finally {
				this.activeClient = undefined;
				try {
					await client.close();
				} catch {
					// Ignore close errors while reconnecting.
				}
			}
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
		const domain = replyDomain();
		listeners = [
			...mailboxes.map((mailbox) => new MailboxListener({ ...connection, mailbox })),
			...sharedMailboxes.map((mailbox) => new MailboxListener({ ...connection, mailbox, onlyAddressedTo: domain })),
		];
	}
	for (const listener of listeners) listener.start();
	return true;
}

export async function stopMailboxListener(): Promise<void> {
	await Promise.all(listeners.map((listener) => listener.stop()));
	listeners = [];
}
