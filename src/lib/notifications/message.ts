import type { Locale } from "../i18n/locale";
import { protectionLabel } from "../liveness/protection";
import { absoluteUrl } from "../seo/site";
import { receiptLink } from "../submissions/receipt_link";
import { notificationLink } from "./links";
import type { NotificationKind } from "./schema";

type Message = {
	kind: NotificationKind;
	submissionId: bigint;
	locale: Locale;
	confirm?: string;
	unsubscribe: string;
};

const notices: Record<Locale, Record<NotificationKind, [subject: string, description: string]>> = {
	en: {
		confirm: [
			"Confirm your case updates",
			"Someone requested email updates for a case on Phishing Support. Confirm only if you made this request.",
		],
		removal: ["Site removal confirmed", "Our independent checks confirmed removal or suspension of the reported sites covered by this case."],
		recurrence: [protectionLabel.recurrence, "An independent check confirmed harmful content again after the earlier removal. Avoid the links in the original report."],
		changed: ["Verification changed", "Our latest check no longer confirms the previous removal. This alone does not establish a return of harmful content."],
		correction: [
			"Correction to a case report",
			"We corrected one or more findings in this case. Please check the case page for the current assessment and the progress of any withdrawals.",
		],
		evidence: [
			"More information could help",
			"We could not complete the check. If you already have more context, you can use “Edit instructions” on the case page before asking for another analysis. Anything you add is public. Do not revisit the site or share passwords, codes, personal details or private links.",
		],
	},
	de: {
		confirm: [
			"E-Mail-Updates bestätigen",
			"Jemand hat E-Mail-Updates zu einem Fall bei Phishing Support angefordert. Bestätige nur, wenn du diese Anfrage selbst gestellt hast.",
		],
		removal: ["Abschaltung bestätigt", "Unsere unabhängigen Prüfungen haben bestätigt, dass die in diesem Fall gemeldeten Websites entfernt oder gesperrt wurden."],
		recurrence: ["Schädliche Inhalte erneut bestätigt", "Eine unabhängige Prüfung hat nach der Abschaltung erneut schädliche Inhalte bestätigt. Meide die Links aus der ursprünglichen Meldung."],
		changed: ["Prüfergebnis geändert", "Bei der letzten Prüfung konnten wir die Abschaltung nicht mehr bestätigen. Ob erneut schädliche Inhalte vorliegen, lässt sich daraus allein nicht ableiten."],
		correction: [
			"Korrektur einer Meldung",
			"Wir haben eine oder mehrere Feststellungen in diesem Fall korrigiert. Die Fallseite zeigt die aktuelle Bewertung und den Stand der Rücknahmen.",
		],
		evidence: [
			"Weitere Hinweise könnten helfen",
			"Wir konnten die Prüfung nicht abschließen. Wenn du bereits mehr weißt, kannst du über „Edit instructions“ auf der Fallseite Hinweise für eine neue Analyse hinterlassen. Alle Angaben sind öffentlich. Rufe die Website nicht erneut auf. Teile keine Passwörter, Codes, persönlichen Daten oder privaten Links.",
		],
	},
};

/** Never interpolate a submitted URL, case text, provider response or operator notes. */
export function notificationMessage({ kind, locale, submissionId, confirm, unsubscribe }: Message) {
	const [subject, description] = notices[locale][kind];
	const de = locale === "de";
	const action = kind === "confirm" ? [
		notificationLink(locale, "confirm", confirm!),
		de
			? "Der Link läuft 24 Stunden nach der Anfrage ab. Falls du keine Updates angefordert hast, ignoriere diese E-Mail oder storniere die Anfrage."
			: "The link expires 24 hours after the request. If you did not request updates, ignore this message or cancel the request.",
	] : [
		de ? "Fall bei Phishing Support ansehen" : "View the case on Phishing Support",
		absoluteUrl(`${receiptLink(submissionId)}?lang=${locale}`),
		de ? "Von diesem Fall abmelden" : "Unsubscribe from this case",
	];
	return { subject, text: [description, ...action, notificationLink(locale, "unsubscribe", unsubscribe)].join("\n\n") };
}
