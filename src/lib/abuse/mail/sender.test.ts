import { describe, expect, test } from "bun:test";
import { simpleParser } from "mailparser";

import { GNAME_HIDE_MY_EMAIL_FIELD, GNAME_RELAY_ADDRESS, gnameRelayedMail } from "./fixtures/hide_my_email";
import { fromAddressesOf, hideMyEmailFieldsIn, mailSender } from "./sender";

describe("mailSender", () => {
	const relay = "gname_at_gname_net_qx63d5d6x3092w_5f8q0838@icloud.com";
	const hme = (sender: string) => `p=chrome_hedger.4f@icloud.com; d=; f=samuel.scheit@me.com; r=to; s=${sender}`;

	test("a Hide My Email relay address gives the sender it spells out and its one X-ICLOUD-HME field names", () => {
		expect(mailSender(relay, [hme("gname@gname.net")])).toBe("gname@gname.net");
		expect(mailSender(relay.toUpperCase(), [hme("GName@GName.net")])).toBe("gname@gname.net");
		// The field's parameters in any order, `s` first included.
		expect(mailSender(relay, ["s=gname@gname.net; p=chrome_hedger.4f@icloud.com"])).toBe("gname@gname.net");
		// A sender with dots and hyphens in its own name: Alibaba Cloud's code to an alias.
		expect(mailSender("system-sg_at_notice_alibabacloud_com_ab12cd34ef56_78gh90ij@icloud.com", [hme("system-sg@notice.alibabacloud.com")])).toBe("system-sg@notice.alibabacloud.com");
	});

	test("any other mail keeps its own sender", () => {
		// Not relayed: the field is ignored, whatever it names.
		expect(mailSender("Attacker@Evil.Example", [hme("gname@gname.net")])).toBe("attacker@evil.example");
		expect(mailSender("gname@gname.net")).toBe("gname@gname.net");
		// An iCloud address that is not GNAME's relay address, or a field naming a sender the relay address does not spell out.
		expect(mailSender("friend@icloud.com", [hme("gname@gname.net")])).toBe("friend@icloud.com");
		expect(mailSender("attacker_at_evil_example_ab12_cd34@icloud.com", [hme("gname@gname.net")])).toBe("attacker_at_evil_example_ab12_cd34@icloud.com");
		// The relay address must continue after the sender: a prefix of it, or the bare spelled-out sender, is not it.
		expect(mailSender("gname_at_gname_net@icloud.com", [hme("gname@gname.net")])).toBe("gname_at_gname_net@icloud.com");
		expect(mailSender("gname_at_gname_net_tok@icloud.com", [hme("gname@gname.netx")])).toBe("gname_at_gname_net_tok@icloud.com");
		// Not exactly one field: none, two (a sender's own beside iCloud's), or one without `s`, or with no mailbox in it.
		expect(mailSender(relay)).toBe(relay);
		expect(mailSender(relay, [hme("gname@gname.net"), hme("gname@gname.net")])).toBe(relay);
		expect(mailSender(relay, ["p=chrome_hedger.4f@icloud.com; r=to"])).toBe(relay);
		expect(mailSender(relay, ["s=gname"])).toBe(relay);
		expect(mailSender(relay, ["s=a@b@gname.net"])).toBe(relay);
		// iCloud's own domain only: a lookalike is an ordinary sender.
		expect(mailSender("gname_at_gname_net_tok@icloud.com.evil.example", [hme("gname@gname.net")])).toBe("gname_at_gname_net_tok@icloud.com.evil.example");
		expect(mailSender("", [hme("gname@gname.net")])).toBe("");
	});
});

describe("hideMyEmailFieldsIn", () => {
	test("reads the field from IMAP's header-fields answer, as imapflow returned it in production, folded or not", () => {
		expect(hideMyEmailFieldsIn(Buffer.from(`x-icloud-hme: ${GNAME_HIDE_MY_EMAIL_FIELD}\r\n\r\n`))).toEqual([GNAME_HIDE_MY_EMAIL_FIELD]);
		expect(hideMyEmailFieldsIn(Buffer.from("X-ICLOUD-HME: p=a@icloud.com;\r\n s=gname@gname.net\r\n\r\n"))).toEqual(["p=a@icloud.com; s=gname@gname.net"]);
		expect(hideMyEmailFieldsIn(Buffer.from("x-icloud-hme: s=a@b.example\r\nx-icloud-hme: s=c@d.example\r\n\r\n"))).toEqual(["s=a@b.example", "s=c@d.example"]);
		expect(hideMyEmailFieldsIn(Buffer.from("\r\n"))).toEqual([]);
		expect(hideMyEmailFieldsIn(undefined)).toEqual([]);
	});
});

describe("fromAddressesOf", () => {
	const parse = (params: Partial<Parameters<typeof gnameRelayedMail>[0]> = {}) => simpleParser(gnameRelayedMail({ subject: "GNAME: Verify your email address", body: "x", messageId: "419f6aa0@alibaba.com", ...params }));

	test("GNAME's mail relayed to the reporter alias, in production's header shape, is from gname@gname.net", async () => {
		expect(fromAddressesOf(await parse())).toEqual(["gname@gname.net"]);
	});

	test("a relayed mail without iCloud's one field, or one naming a sender the relay address does not spell out, keeps the relay address", async () => {
		expect(fromAddressesOf(await parse({ hideMyEmail: [] }))).toEqual([GNAME_RELAY_ADDRESS]);
		expect(fromAddressesOf(await parse({ hideMyEmail: [GNAME_HIDE_MY_EMAIL_FIELD, GNAME_HIDE_MY_EMAIL_FIELD] }))).toEqual([GNAME_RELAY_ADDRESS]);
		expect(fromAddressesOf(await parse({ from: "attacker_at_evil_example_ab12_cd34@icloud.com" }))).toEqual(["attacker_at_evil_example_ab12_cd34@icloud.com"]);
		// Not relayed at all: the field is ignored.
		expect(fromAddressesOf(await parse({ from: "Abuse@Evil.Example" }))).toEqual(["abuse@evil.example"]);
	});

	test("several From mailboxes are all kept, none resolved; none is an empty list", async () => {
		const several = await simpleParser(Buffer.from(`From: ${GNAME_RELAY_ADDRESS}, b@example.com\r\nX-ICLOUD-HME: ${GNAME_HIDE_MY_EMAIL_FIELD}\r\n\r\nx`));
		expect(fromAddressesOf(several)).toEqual([GNAME_RELAY_ADDRESS, "b@example.com"]);
		expect(fromAddressesOf(await simpleParser(Buffer.from("Subject: x\r\n\r\nx")))).toEqual([]);
	});
});
