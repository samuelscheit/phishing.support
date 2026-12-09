import { randomUUID } from "node:crypto";

import { ImapFlow, type ImapFlowOptions } from "imapflow";
import { simpleParser } from "mailparser";

import { imapConfig, type ImapConfig } from "../../../mail/config";
import { sleep as realSleep, type Sleep } from "../../../util/sleep";
import { HIDE_MY_EMAIL_FIELD, hideMyEmailFieldsIn, mailSender } from "../../mail/sender";
import { normalizeMailbox } from "../../mail/shared";
import { deleteExpiredLocks, tryAcquireLock } from "../../persistence/locks";
import { ProviderSubmissionNotSentError } from "../submission_contracts";
import type { ExclusiveResource } from "./exclusive";

/**
 * The verification-code mail a provider's form sends before it accepts a
 * report: who sends it, what its subject says, and the pattern whose first
 * group is the code. Plain data, so it is part of the provider's pinned
 * definition hash.
 */
export type MailedCodeSpec = {
	/** Named in errors: "Eranet", "GNAME". */
	provider: string;
	/** The domains the provider sends from; a subdomain of one is the same sender. */
	senderDomains: readonly string[];
	/** Lower-case text the subject must contain. */
	subjectPattern: string;
	/** A regular expression source; group 1 is the code. Matched case-insensitively against the text with tags and runs of white space collapsed. */
	codePattern: string;
	/** Where the code stands: the body (default) or the subject ("Your one-time verification key is TPSD5P"). */
	codeSource?: "subject";
	/** A mail older than this after the request is not its answer. */
	maxAgeMs: number;
	/** How long the reader waits for the mail. */
	waitMs: number;
};

export type MailedCodeReader = (requestedAt: Date, signal?: AbortSignal) => Promise<string>;

const POLL_MS = 5_000;

/**
 * The mailbox a provider mails its codes to, held by one submission from its
 * code request until its last request with the code (`withExclusive`), per
 * provider: a second request meanwhile meets a cooldown (GNAME: "Email has
 * been sent, please click send after N seconds") or voids the first code
 * (Juming, production 2026-12-06: two runs requested codes for
 * support@phishing.support two seconds apart, and both were refused
 * "抱歉！邮箱验证码不正确或已失效"). Its lease outlives the external job's
 * 10-minute deadline, so a crashed holder frees it on its own; a waiting job
 * looks again after the lane's shortest wait.
 */
export function codeMailbox(spec: Pick<MailedCodeSpec, "provider">, address: string): ExclusiveResource {
	const mailbox = normalizeMailbox(address) ?? address.trim().toLowerCase();
	return { key: `mailed-code:${spec.provider}:${mailbox}`, describe: `${spec.provider}'s code mailbox ${mailbox}`, leaseMs: 15 * 60_000, retryAfterMs: 60_000 };
}

/**
 * The provider's answer that the code it was given is wrong or expired, as
 * `pattern` recognises it: it filed nothing, and a run with a fresh code may
 * pass, so the executor takes the marker back and the job retries
 * (`ProviderSubmissionNotSentError`), never a rejection.
 */
export function codeRefusal(spec: Pick<MailedCodeSpec, "provider">, answer: string, pattern: RegExp): ProviderSubmissionNotSentError | undefined {
	return pattern.test(answer) ? new ProviderSubmissionNotSentError(`${spec.provider} refused its mailed code, so it filed nothing: ${answer}`) : undefined;
}

/** How long a read code mail stays claimed: well past the window any later request could find it in. */
const CODE_CLAIM_MS = 60 * 60_000;
const CODE_CLAIM_PREFIX = "mailed-code-used:";

/**
 * Claim a code mail for this read: false when another read already took it.
 * A code is the answer to one request; a run whose code was voided, or the
 * next holder of the mailbox, never reads it again.
 */
async function claimCodeMail(key: string): Promise<boolean> {
	await deleteExpiredLocks(CODE_CLAIM_PREFIX);
	return tryAcquireLock(`${CODE_CLAIM_PREFIX}${key}`, randomUUID(), CODE_CLAIM_MS);
}

function senderMatches(spec: MailedCodeSpec, from: string): boolean {
	const separator = from.lastIndexOf("@");
	if (separator < 0) return false;
	const domain = from.slice(separator + 1).toLowerCase();
	return spec.senderDomains.some((sender) => domain === sender || domain.endsWith(`.${sender}`));
}

/** The code in one decoded mail, if it is the provider's verification mail. */
export function mailedCodeFrom(spec: MailedCodeSpec, mail: { from: string; subject: string; body: string }): string | undefined {
	if (!senderMatches(spec, mail.from)) return undefined;
	if (!mail.subject.toLowerCase().includes(spec.subjectPattern)) return undefined;
	const text = (spec.codeSource === "subject" ? mail.subject : mail.body).replace(/<[^>]+>/g, " ").replace(/&nbsp;/gi, " ").replace(/\s+/g, " ");
	return new RegExp(spec.codePattern, "i").exec(text)?.[1];
}

/**
 * The mailbox settings, the connection and the pause between polls; tests pass fakes instead of
 * mocking modules or changing the process environment, which work another test file left running
 * can change under them.
 */
export type MailedCodeIo = {
	config?: () => ImapConfig | undefined;
	imap?: (options: ImapFlowOptions) => Pick<ImapFlow, "connect" | "getMailboxLock" | "search" | "fetch" | "logout"> & Partial<Pick<ImapFlow, "on" | "off" | "close" | "usable">>;
	sleep?: Sleep;
	/** Takes a code mail for one read (`claimCodeMail`). */
	claim?: (key: string) => Promise<boolean>;
};

/**
 * Wait for the code the provider mails after `requestedAt`. The mailbox is
 * opened read-only and searched by time only, so the IMAP listener's own
 * bookkeeping is untouched; the newest matching code no other read has
 * claimed wins, and is claimed (`claimCodeMail`). The sender is
 * matched here, from the envelope: iCloud's IMAP FROM search matches only a
 * sender's full host, so a code from a subdomain (Alibaba Cloud's
 * system-sg@notice.alibabacloud.com) was never found by a search for its domain,
 * and a code relayed to a Hide My Email alias names iCloud as its sender
 * (`mailSender`).
 */
export function mailedCodeReader(spec: MailedCodeSpec, io: MailedCodeIo = {}): MailedCodeReader {
	const openImap = io.imap ?? ((options) => new ImapFlow(options));
	const mailbox = io.config ?? imapConfig;
	const claim = io.claim ?? claimCodeMail;
	return async (requestedAt, signal) => {
		const sleep: Sleep = io.sleep ?? ((ms) => realSleep(ms, signal));
		const config = mailbox();
		if (!config) throw new Error(`${spec.provider} reporting requires the IMAP mailbox to receive its verification code.`);
		const deadline = Date.now() + spec.waitMs;
		const options: ImapFlowOptions = { host: config.host, port: config.port, secure: config.secure, auth: { user: config.user, pass: config.pass }, logger: false, disableAutoIdle: true };
		type ActiveClient = {
			client: ReturnType<typeof openImap>;
			onError: (error: unknown) => void;
			socketError: () => unknown;
		};
		let active: ActiveClient | undefined;
		const closeActive = async () => {
			if (!active) return;
			const current = active;
			active = undefined;
			current.client.off?.("error", current.onError);
			await current.client.logout().catch(() => undefined);
			current.client.close?.();
		};
		const connectActive = async (): Promise<ActiveClient> => {
			const client = openImap(options);
			let socketError: unknown;
			const onError = (error: unknown) => {
				socketError ??= error;
				client.close?.();
			};
			// ImapFlow emits `error` on established connections (e.g. ETIMEDOUT during sleep);
			// without a listener it escapes as an uncaughtException and kills the server.
			client.on?.("error", onError);
			const next: ActiveClient = { client, onError, socketError: () => socketError };
			active = next;
			try {
				await client.connect();
				return next;
			} catch (error) {
				await closeActive();
				throw error;
			}
		};

		// Per mailbox, the highest UID already read: each poll after the first reads only newer mail.
		const seen = new Map<string, number>();
		let lastError: unknown;
		try {
			while (Date.now() < deadline) {
				signal?.throwIfAborted();
				try {
					if (active && (active.socketError() || active.client.usable === false)) {
						lastError = active.socketError() ?? new Error("IMAP connection lost.");
						await closeActive();
					}
					const current = active ?? await connectActive();
					// A code mail no server rule filed stays in a shared folder; the search by sender reads nothing else there.
					for (const mailbox of [...config.mailboxes, ...config.sharedMailboxes]) {
						const lock = await current.client.getMailboxLock(mailbox, { readOnly: true });
						try {
							const last = seen.get(mailbox);
							const found = await current.client.search(last === undefined ? { since: new Date(requestedAt.getTime() - 60_000) } : { uid: `${last + 1}:*` }, { uid: true });
							// "n:*" always matches the newest message, even one already read.
							const uids = (found || []).filter((uid) => last === undefined || uid > last);
							// The provider's mails, by UID, with who sent them.
							const candidates = new Map<number, string>();
							if (uids.length > 0) for await (const message of current.client.fetch(uids, { envelope: true, headers: [HIDE_MY_EMAIL_FIELD] }, { uid: true })) {
								const at = message.envelope?.date ? new Date(message.envelope.date).getTime() : 0;
								if (at < requestedAt.getTime() - 5_000 || at > requestedAt.getTime() + spec.maxAgeMs) continue;
								const sender = mailSender(message.envelope?.from?.[0]?.address ?? "", hideMyEmailFieldsIn(message.headers));
								if (senderMatches(spec, sender)) candidates.set(message.uid, sender);
							}
							const codes: { at: number; code: string; key: string }[] = [];
							if (candidates.size > 0) for await (const message of current.client.fetch([...candidates.keys()], { envelope: true, source: true }, { uid: true })) {
								const at = message.envelope?.date ? new Date(message.envelope.date).getTime() : 0;
								if (!message.source) continue;
								const parsed = await simpleParser(message.source);
								const code = mailedCodeFrom(spec, {
									from: candidates.get(message.uid) ?? "",
									subject: message.envelope?.subject ?? "",
									body: typeof parsed.html === "string" && parsed.html ? parsed.html : parsed.text ?? "",
								});
								if (code) codes.push({ at, code, key: `${spec.provider}:${message.envelope?.messageId ?? `${mailbox}:${message.uid}`}` });
							}
							if (current.socketError() || current.client.usable === false) {
								throw current.socketError() ?? new Error("IMAP connection lost.");
							}
							// Advance `seen` only after the mailbox read succeeded so a mid-fetch drop does not skip unread UIDs.
							if (uids.length > 0) seen.set(mailbox, Math.max(last ?? 0, ...uids));
							else if (last === undefined) seen.set(mailbox, 0);
							for (const found of codes.sort((a, b) => b.at - a.at)) {
								if (await claim(found.key)) return found.code;
							}
						} finally {
							lock.release();
						}
					}
					if (current.socketError() || current.client.usable === false) {
						throw current.socketError() ?? new Error("IMAP connection lost.");
					}
					lastError = undefined;
				} catch (error) {
					signal?.throwIfAborted();
					lastError = error;
					await closeActive();
				}
				if (Date.now() >= deadline) break;
				await sleep(POLL_MS);
			}
			if (lastError) throw lastError;
			throw new Error(`${spec.provider}'s verification code did not arrive in time.`);
		} finally {
			await closeActive();
		}
	};
}
