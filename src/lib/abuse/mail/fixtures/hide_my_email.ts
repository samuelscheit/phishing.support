/** iCloud's relay address for gname@gname.net, as GNAME's mails to the reporter alias carry it. */
export const GNAME_RELAY_ADDRESS = "gname_at_gname_net_qx63d5d6x3092w_5f8q0838@icloud.com";

/** The Hide My Email alias GNAME files under (GNAME_REPORTER_EMAIL in production). */
export const REPORTER_ALIAS = "chrome_hedger.4f@icloud.com";

/** The field iCloud adds to GNAME's relayed mail. */
export const GNAME_HIDE_MY_EMAIL_FIELD = `p=${REPORTER_ALIAS}; d=; f=samuel.scheit@me.com; r=to; s=gname@gname.net`;

/**
 * A mail GNAME sent to the reporter alias, as it reached the account's INBOX:
 * the header block of its code mail of 2026-12-06 09:51 UTC (UID 18681), with
 * the signatures and opaque scanner fields left out. iCloud authenticated
 * gname.net and relayed it under `GNAME_RELAY_ADDRESS`, appending its
 * `X-ICLOUD-HME` field below the sender's own headers.
 */
export function gnameRelayedMail(params: { subject: string; body: string; messageId: string; hideMyEmail?: readonly string[]; from?: string }): Buffer {
	const lines = [
		"Return-path: <gname_at_gname_net_qx63d5d6x3092w_5f8q0838@icloud.com>",
		"Original-recipient: rfc822;samuel.scheit@me.com",
		"Received: from p00-icloudmta-smtpin-us-west-1a-20-percent-3 by p142-mailgateway-smtp-5fb6bb758f-nkm2t (mailgateway 2646B208)",
		" with SMTP id 525c61fb-b43f-4943-bde5-ef94901515e1 for <samuel.scheit@me.com>; Sun, 6 Dec 2026 09:51:40 GMT",
		"X-Apple-MoveToFolder: INBOX ",
		"X-Apple-Action: MOVE_TO_FOLDER/INBOX",
		"Received: from out24-146.sg.a.dm.aliyun.com (out24-146.sg.a.dm.aliyun.com [8.219.24.146])",
		" by p00-icloudmta-smtpin-us-west-1a-20-percent-3 (Postfix) with ESMTPS id 6F5B318000B7 for <samuel.scheit@me.com>; Sun, 06 Dec 2026 09:51:37 +0000 (UTC)",
		"X-ICL-Score: 2.333033224220",
		"Authentication-Results: bimi.icloud.com; bimi=skipped reason=\"insufficient dmarc\"",
		"X-ARC-Info: policy=fail; arc=none; r1=-20; r2=0",
		"Authentication-Results: arc.icloud.com; arc=none",
		"Authentication-Results: dmarc.icloud.com; dmarc=pass header.from=gname.net",
		"X-DMARC-Policy: v=DMARC1;p=none;rua=mailto:dmarc_report@service.aliyun.com",
		"X-DMARC-Info: pass=pass; dmarc-policy=none; s=r1; d=r1; pdomain=gname.net",
		"Authentication-Results: dkim-verifier.icloud.com; dkim=pass header.d=gname.net header.i=@gname.net header.b=kIUR3V+Y",
		"Authentication-Results: dkim-verifier.icloud.com; dkim=pass header.d=dm-fbl.aliyuncs.com header.i=@dm-fbl.aliyuncs.com header.b=5UHU6RaY",
		"Received-SPF: pass (spf.icloud.com: domain of gname@gname.net designates 8.219.24.146 as permitted sender) receiver=spf.icloud.com; client-ip=8.219.24.146; helo=out24-146.sg.a.dm.aliyun.com; envelope-from=gname@gname.net",
		"Authentication-Results: spf.icloud.com; spf=pass (spf.icloud.com: domain of gname@gname.net designates 8.219.24.146 as permitted sender) smtp.mailfrom=gname@gname.net",
		"X-AliDM-RcptTo: Y2hyb21lX2hlZGdlci40ZkBpY2xvdWQuY29t",
		"Feedback-ID: default:gname@gname.net:excellent_ApiTrigger:155097",
		"Received: from chitu-hsf(mailfrom:gname@gname.net fp:ma_8000000342735930237 cluster:dm-ay35sg-a)",
		" by smtp.aliyun-inc.com(127.0.0.1); Sun, 06 Dec 2026 17:51:34 +0800",
		"Date: Sun, 06 Dec 2026 17:51:34 +0800",
		`From: GNAME <${params.from ?? GNAME_RELAY_ADDRESS}>`,
		`To: Hide My Email <${REPORTER_ALIAS}>`,
		`Message-ID: <${params.messageId}>`,
		`Subject: ${params.subject}`,
		"MIME-Version: 1.0",
		"Content-Type: text/html; charset=\"UTF-8\"",
		"Content-Transfer-Encoding: 8bit",
		...(params.hideMyEmail ?? [GNAME_HIDE_MY_EMAIL_FIELD]).map((field) => `X-ICLOUD-HME: ${field}`),
	];
	return Buffer.from([...lines, "", params.body].join("\r\n"));
}
