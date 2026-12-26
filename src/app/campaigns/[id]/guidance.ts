import type { PublicCampaignVisitor, VisitorKind } from "@/lib/campaign/public_view";
import { visitorKinds } from "@/lib/campaign/kinds";
import type { Locale } from "@/lib/i18n/locale";
import type { Basis } from "./copy";

/** The visitor can describe what happened without disclosing any values. */
export type Exposure = VisitorKind | "opened" | "downloaded" | "ran" | "access" | "unsure";
export type Action = { text: string; url?: string };

const EN = {
	title: "What happened?",
	hint: "Choose all that apply. Your choices stay on this device.",
	now: "What to do now",
	today: "Follow up today",
	choice: {
		opened: "Opened a link", downloaded: "Downloaded a file", ran: "Ran a file or command", access: "Granted access",
		password: "Entered a password", code: "Shared a code", email: "Shared my email", phone: "Shared my number",
		card: "Entered card details", payment: "Sent money", personal: "Shared personal details", unsure: "I’m unsure",
	} satisfies Record<Exposure, string>,
	close: "Close the page. If you did nothing else, check your downloads and watch for unexpected prompts.",
	download: "Leave the file unopened. Ask your IT team to check it or remove it and run a scan with updated security software.",
	ran: "Stop using that device for sign-ins or payments. Use a different trusted device for the steps below.",
	scan: "Contact your IT team or a trusted technician. Run a full scan with updated security software.",
	access: "End any remote session. From a trusted device, revoke unknown app permissions and sign out unfamiliar sessions.",
	unsure: "Close the page. Check recent downloads and account activity. Ask your IT team or a trusted person for help if anything is unfamiliar.",
	card: "Call the card issuer using the number on your card. Ask them to block the card and check for unfamiliar charges.",
	payment: "Contact your bank or payment provider immediately through its official app or a known number. Ask if they can stop or reverse the payment.",
	paymentCode: "The code may approve a payment. Contact your bank immediately using a trusted number.",
	unknownCode: "Contact the service that sent the code. If it was a bank code, call the bank immediately.",
	accountCode: "Someone may be able to sign in as you. Sign out unfamiliar sessions and check your account recovery details.",
	password: (domain?: string) => `Open ${domain ?? "the official site or app"} yourself and change your password. Change it wherever else you reused it.`,
	recover: "Recover your account if you can no longer sign in",
	devices: "Review devices and sign out unfamiliar sessions",
	email: "Watch for follow-up messages, especially on accounts that use this email address. Open the official app directly.",
	phone: "Treat unexpected calls and texts with caution. Hang up and call back using a number you know. Never share a sign-in code.",
	personal: "Be wary of messages that use your personal details. If you shared an ID document, contact its issuer for advice.",
	scanAccounts: "Use a trusted device to change passwords for accounts you used on the affected device.",
	activity: "Check Recent security activity",
	forwarding: "Remove unfamiliar email forwarding rules and filters",
	mfa: "Turn on 2-step verification for the affected accounts",
	contacts: "Warn your contacts if messages were sent in your name.",
	statements: "Review bank and card statements for unfamiliar transactions. Report any to your provider promptly.",
	told: (brands: readonly string[]) => `We reported the site to ${brands.join(" and ")}. Contact them directly for help with your own account.`,
};

const DE: typeof EN = {
	title: "Was ist passiert?",
	hint: "Wählen Sie alles Zutreffende. Ihre Auswahl bleibt auf diesem Gerät.",
	now: "Was jetzt zu tun ist",
	today: "Heute noch prüfen",
	choice: {
		opened: "Link geöffnet", downloaded: "Datei geladen", ran: "Datei oder Befehl ausgeführt", access: "Zugriff gewährt",
		password: "Passwort eingegeben", code: "Code weitergegeben", email: "E-Mail-Adresse genannt", phone: "Telefonnummer genannt",
		card: "Kartendaten eingegeben", payment: "Geld gesendet", personal: "Persönliche Daten geteilt", unsure: "Ich bin unsicher",
	},
	close: "Schließen Sie die Seite. Wenn Sie sonst nichts getan haben, prüfen Sie Ihre Downloads und achten Sie auf unerwartete Aufforderungen.",
	download: "Öffnen Sie die Datei nicht. Lassen Sie die Datei von Ihrer IT prüfen oder löschen Sie sie und führen Sie einen Virenscan mit aktueller Schutzsoftware durch.",
	ran: "Nutzen Sie das Gerät vorerst nicht für Anmeldungen oder Zahlungen. Verwenden Sie für die nächsten Schritte ein anderes, vertrauenswürdiges Gerät.",
	scan: "Kontaktieren Sie Ihre IT oder eine Fachperson Ihres Vertrauens. Führen Sie mit aktueller Schutzsoftware einen vollständigen Virenscan durch.",
	access: "Beenden Sie jede Fernwartung. Entziehen Sie unbekannten Apps auf einem vertrauenswürdigen Gerät den Zugriff und melden Sie unbekannte Sitzungen ab.",
	unsure: "Schließen Sie die Seite. Prüfen Sie Ihre Downloads und Kontoaktivitäten. Wenn Ihnen etwas unbekannt vorkommt, fragen Sie Ihre IT oder eine Vertrauensperson.",
	card: "Rufen Sie den Kartenanbieter unter der Nummer auf Ihrer Karte an. Lassen Sie die Karte sperren und prüfen Sie die Umsätze.",
	payment: "Kontaktieren Sie sofort Ihre Bank oder Ihren Zahlungsdienst über die offizielle App oder eine bekannte Nummer. Fragen Sie, ob sich die Zahlung stoppen oder rückgängig machen lässt.",
	paymentCode: "Der Code kann eine Zahlung freigeben. Rufen Sie Ihre Bank sofort unter einer bekannten Nummer an.",
	unknownCode: "Kontaktieren Sie den Dienst, der Ihnen den Code geschickt hat. War es ein Bankcode, rufen Sie sofort Ihre Bank an.",
	accountCode: "Jemand könnte sich mit Ihrem Konto anmelden. Melden Sie unbekannte Sitzungen ab und prüfen Sie Ihre Daten zur Kontowiederherstellung.",
	password: (domain) => `Öffnen Sie ${domain ?? "die offizielle Seite oder App"} selbst und ändern Sie Ihr Passwort. Ändern Sie es überall, wo Sie es erneut verwendet haben.`,
	recover: "Stellen Sie Ihr Konto wieder her, falls Sie sich nicht mehr anmelden können",
	devices: "Prüfen Sie angemeldete Geräte und melden Sie unbekannte Sitzungen ab",
	email: "Rechnen Sie mit weiteren Nachrichten an diese Adresse. Öffnen Sie die offizielle App direkt.",
	phone: "Seien Sie vorsichtig bei unerwarteten Anrufen und SMS. Rufen Sie unter einer bekannten Nummer zurück. Geben Sie keine Anmeldecodes weiter.",
	personal: "Seien Sie vorsichtig bei Nachrichten, die Ihre persönlichen Daten enthalten. Bei einem geteilten Ausweisdokument hilft die ausstellende Behörde weiter.",
	scanAccounts: "Ändern Sie auf einem vertrauenswürdigen Gerät die Passwörter für die auf dem betroffenen Gerät genutzten Konten.",
	activity: "Prüfen Sie die letzten Sicherheitsaktivitäten",
	forwarding: "Entfernen Sie unbekannte Weiterleitungen und E-Mail-Filter",
	mfa: "Aktivieren Sie die Bestätigung in zwei Schritten für die betroffenen Konten",
	contacts: "Warnen Sie Ihre Kontakte, falls Nachrichten in Ihrem Namen versendet wurden.",
	statements: "Prüfen Sie Konto- und Kartenabrechnungen auf unbekannte Umsätze. Melden Sie diese umgehend Ihrem Anbieter.",
	told: (brands) => `Wir haben die Seite ${brands.join(" und ")} gemeldet. Wenden Sie sich für Hilfe zu Ihrem Konto auch direkt an den Anbieter.`,
};

export const HELP = { en: EN, de: DE };

/** Observed fields affect the order only. A capture cannot rule out other exposures. */
export function exposureChoices(visitor: PublicCampaignVisitor): Exposure[] {
	return [...new Set<Exposure>(["opened", ...visitor.kinds, "downloaded", "ran", "access", "password", "card", "payment", ...visitorKinds, "unsure"])];
}

/** Combine overlapping risks once, in urgency order, based only on what the visitor selected. */
export function guidanceFor(locale: Locale, visitor: PublicCampaignVisitor, basis: Basis, selected: readonly Exposure[]) {
	const copy = HELP[locale];
	const { brand } = visitor;
	const links = brand?.links;
	const has = (kind: Exposure) => selected.includes(kind);
	const bankCode = has("code") && basis === "payment";
	const accountCode = has("code") && basis === "credentials";
	const account = has("password") || accountCode || has("access");
	const money = has("payment") || has("card") || bankCode;
	const now: Action[] = [];
	const today: Action[] = [];

	if (has("ran")) now.push({ text: copy.ran });
	if (has("access")) now.push({ text: copy.access });
	if (has("payment")) now.push({ text: copy.payment });
	if (has("card")) now.push({ text: copy.card });
	if (has("code")) now.push({ text: bankCode ? copy.paymentCode : accountCode ? copy.accountCode : copy.unknownCode });
	if (has("password")) now.push({ text: copy.password(brand?.domain) });
	if (account) {
		if (links?.devices || has("password")) now.push({ text: copy.devices, url: links?.devices });
		if (links?.recover) now.push({ text: copy.recover, url: links.recover });
		if (links?.activity) today.push({ text: copy.activity, url: links.activity });
		if (links?.forwarding) today.push({ text: copy.forwarding, url: links.forwarding });
		today.push({ text: copy.mfa, url: links?.security }, { text: copy.contacts });
	}
	if (money) today.push({ text: copy.statements });
	if (has("ran") || has("access")) {
		now.push({ text: copy.scan });
		today.push({ text: copy.scanAccounts });
	} else if (has("downloaded")) now.push({ text: copy.download });
	for (const kind of ["email", "phone", "personal", "unsure"] as const) {
		if (has(kind)) now.push({ text: copy[kind] });
	}
	if (has("opened") && !now.length) now.push({ text: copy.close });
	return { now, today, account };
}
