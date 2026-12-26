import { smtpConfigured, smtpReturnPath, smtpSender } from "../mail/config";
import { SITE_URL } from "../seo/site";

/** The request handler and worker agree on whether a usable verification email can be sent. */
export function notificationSender() {
	if (!smtpConfigured()) return;
	try {
		const url = new URL(SITE_URL);
		const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
		if (url.protocol !== "https:" && !(loopback && url.protocol === "http:")) return;
		if (url.username || url.password || url.search || url.hash) return;
		return { from: smtpSender(), returnPath: smtpReturnPath() };
	} catch {
		return;
	}
}
