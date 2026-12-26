import { cleanMailText } from "../../abuse/mail/clean_text";

/** Hints for human review, only in replies already classified as requests for information. */
const keywords = {
	screenshot: /\b(?:screen[ -]?(?:shot|capture)s?|bildschirmfotos?|bildschirmaufnahmen?)\b/i,
	url: /\b(?:urls?|uris?|full links?|active links?|web address(?:es)?|webadressen?|vollständige[nr]? links?)\b/i,
	email: /\b(?:(?:e-?mail|message|full|raw|original) headers?|original (?:e-?mail|message)|eml|mailheader|kopfzeilen?)\b/i,
	steps: /\b(?:steps to (?:access|reproduce)|reproduction steps|reproduce|user[ -]?agent|reproduzieren|schritte)\b/i,
	time: /\b(?:time[ -]?stamps?|time zones?|date and time|zeitstempel|uhrzeit)\b/i,
	technical: /\b(?:logs?|ip address(?:es)?|sha-?256|hash(?:es)?|protokolle?|ip-adressen?)\b/i,
};
export type RequestTopic = keyof typeof keywords | "other";

export function questionOf({ textBody, subject, occurredAt }: { textBody: string | null; subject: string | null; occurredAt: Date }) {
	const { main } = cleanMailText(textBody?.trim() || subject || "");
	const words = main.startsWith(">") ? "" : main.replace(/https?:\/\/\S+/gi, " ");
	const topics: RequestTopic[] = (Object.keys(keywords) as Array<keyof typeof keywords>).filter((key) => keywords[key].test(words));
	if (!topics.length) topics.push("other");
	return { at: occurredAt, topics };
}

/** Multiple questions about the same topic still count as one request for that topic per delivery. */
export function topicsOf(questions: readonly ReturnType<typeof questionOf>[]) {
	return [...new Set(questions.flatMap((question) => question.topics))];
}

export function topicCounts(cases: readonly { reportId: bigint; topics: RequestTopic[] }[]) {
	const mentions = cases.flatMap(({ reportId, topics }) => topics.map((topic) => ({ topic, reportId })));
	return [...Map.groupBy(mentions, (row) => row.topic)].map(([topic, rows]) => ({
		topic, deliveries: rows.length, reports: new Set(rows.map((row) => row.reportId)).size,
	})).sort((a, b) => b.reports - a.reports || b.deliveries - a.deliveries || a.topic.localeCompare(b.topic));
}
