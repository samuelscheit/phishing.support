import { afterAll, beforeEach } from "bun:test";
import { useTemporaryDatabase } from "../../db/test_helpers";

/** A private mail queue and deterministic sender and reply identities. */
export function useEmailWorker() {
	useTemporaryDatabase();
	const sender = process.env.SMTP_FROM;
	const replyDomain = process.env.REPLY_DOMAIN;
	beforeEach(() => {
		process.env.SMTP_FROM = "support@phishing.support";
		process.env.REPLY_DOMAIN = "phishing.support";
	});
	afterAll(() => {
		if (sender === undefined) delete process.env.SMTP_FROM;
		else process.env.SMTP_FROM = sender;
		if (replyDomain === undefined) delete process.env.REPLY_DOMAIN;
		else process.env.REPLY_DOMAIN = replyDomain;
	});
}
