import { definePinned, serviceReporter } from "../kit/pin";

/** The complaint types this service files. */
export type JumingComplaintKind = "phishing" | "malware";

/**
 * Code-owned contract for Juming's fraud and phishing complaint form
 * (www.juming.com/jubao_dyjb.htm, "欺诈·钓鱼举报"), read from the page and
 * `jubao.js` on 2026-12-06. Juming (Hefei Juming Network Technology, IANA
 * 3758) names ymn@juming.com in RDAP, and that mailbox answers every report
 * with "use the Domain Name Abuse Reporting Platform" (2026-12-05), so its
 * domains are reported here. A complaint needs a code Juming mails to the
 * reporter's address, which `/qt/zxts_fayxyz` sends only with the token of
 * the page's own slider (captcha-sdk, `.captcha-slider`; `-113` without it),
 * passed by the browser's solver. The form also requires a contact phone
 * (`lxdh`), which the operator configures (`ABUSE_REPORTER_PHONE`).
 */
export const JUMING_PROVIDER = definePinned({
	key: "juming",
	displayName: "Juming Abuse Complaint",
	version: "2026-12-06.1",
	exactMailboxes: ["ymn@juming.com"],
	registrarIds: [3758],
	supplemental: false,
	origin: "https://www.juming.com",
	pageUrl: "https://www.juming.com/jubao_dyjb.htm",
	/** `tslx`: the page's complaint group, fraud and phishing. */
	complaintGroup: 2,
	/** `sf`: the reporter is an organisation ("企业"), not a person ("个人", 1). */
	reporterType: 2,
	/** `jblx[]`: the form's checkboxes in page order; layui numbers each by its position. */
	categoryOptions: ["诈骗信息/钓鱼邮件", "欺诈钓鱼网站/仿冒网站", "提供数字货币在线交易", "其他"],
	/** A phishing page is "fraud or phishing site / counterfeit site"; the form has no malware type, so malware is "other". */
	categories: { phishing: "欺诈钓鱼网站/仿冒网站", malware: "其他" },
	/** The form's own slider before it mails a code, passed by the browser's own solver. */
	captcha: { solver: "browser_fabric" as const, kind: "juming_slider" as const },
	codeMail: {
		provider: "Juming",
		// The code mail of 2026-12-06 came from "聚名网Juming.Com" <email@chaicp.com>.
		senderDomains: ["chaicp.com", "juming.com"],
		// "邮箱编号(025),在线投诉验证邮箱验证码"
		subjectPattern: "在线投诉验证邮箱验证码",
		// "您的验证码是：<font color="#0000ff">713315</font> [有效期为10分钟]"
		codePattern: "验证码是\\s*[:：]?\\s*(\\d{6})\\b",
		// "[有效期为10分钟]": valid for 10 minutes.
		maxAgeMs: 10 * 60_000,
		waitMs: 4 * 60_000,
	},
	evidence: {
		// The upload takes gif, jpg, png and pdf up to 8 MB.
		acceptedMimeTypes: ["image/png", "image/jpeg"] as const,
		maximumBytes: 8 * 1024 * 1024,
	},
	/** `sm` states no limit; the length the other registrar forms take. */
	maximumDescriptionLength: 1_000,
	reporter: serviceReporter,
});
