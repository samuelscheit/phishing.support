import type { ParsedMail } from "mailparser";

import { flattenAddresses } from "../../imap/rfc";
import { normalizeMailbox } from "./shared";

/** The domain iCloud's Hide My Email relays mail to an alias from. */
const HIDE_MY_EMAIL_DOMAIN = "icloud.com";

/** The header field iCloud adds to a mail it relays to a Hide My Email alias. */
export const HIDE_MY_EMAIL_FIELD = "x-icloud-hme";

/**
 * Who sent a mail. iCloud's Hide My Email delivers mail for an alias (GNAME's
 * reporter mailbox) under a relay address of its own that spells out the
 * sender, `gname_at_gname_net_qx63d5d6x3092w_5f8q0838@icloud.com`, and names
 * the original in `X-ICLOUD-HME: p=<alias>; …; s=gname@gname.net`. The
 * original counts only when the relay address spells it out, a relay address
 * only iCloud gives out, and the mail carries that one field iCloud adds: a
 * second one is a sender's own, written to pass as another.
 */
export function mailSender(from: string, hideMyEmailFields: readonly string[] = []): string {
	const address = from.trim().toLowerCase();
	const separator = address.lastIndexOf("@");
	if (separator < 0 || address.slice(separator + 1) !== HIDE_MY_EMAIL_DOMAIN || hideMyEmailFields.length !== 1) return address;
	const original = /(?:^|;)\s*s=([^;\s]+)/i.exec(hideMyEmailFields[0]!)?.[1]?.toLowerCase();
	const relay = address.slice(0, separator);
	return original && /^[^@]+@[^@]+$/.test(original) && relay.startsWith(`${original.replace("@", "_at_").replace(/\./g, "_")}_`) ? original : address;
}

/** The values of every `X-ICLOUD-HME` field in a raw header block, as IMAP returns `BODY[HEADER.FIELDS (…)]`. */
export function hideMyEmailFieldsIn(headers: Buffer | undefined): string[] {
	if (!headers) return [];
	return [...headers.toString("utf8").replace(/\r?\n[ \t]+/g, " ").matchAll(/^x-icloud-hme:(.*)$/gim)].map((match) => match[1]!.trim());
}

/** A parsed mail's From mailboxes; a single one relayed by Hide My Email is its original sender (`mailSender`). */
export function fromAddressesOf(parsed: Pick<ParsedMail, "from" | "headerLines">): string[] {
	const addresses = flattenAddresses(parsed.from).map((entry) => normalizeMailbox(entry.address)).filter((address): address is string => Boolean(address));
	if (addresses.length !== 1) return addresses;
	const fields = parsed.headerLines.filter((line) => line.key.toLowerCase() === HIDE_MY_EMAIL_FIELD).map((line) => line.line.slice(line.line.indexOf(":") + 1).replace(/\s+/g, " ").trim());
	return [mailSender(addresses[0]!, fields)];
}
