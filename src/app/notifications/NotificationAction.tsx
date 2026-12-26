"use client";

import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { postJson } from "@/lib/http/client";
import type { Locale } from "@/lib/i18n/locale";
import { linkAction, type LinkAction } from "@/lib/notifications/links";

const copy = {
	en: {
		loading: "Reading your email link…",
		invalid: "This link is incomplete. Open the full link from your email.",
		expired: "This link has expired or was already used. If you haven’t confirmed yet, request a new link on the case page.",
		error: "We couldn’t save your choice. Please try again.",
		working: "Saving your choice…",
		confirm: {
			description: "Confirm only if you asked to follow this case. We’ll send updates for one year when a removal is verified, our findings change or more information could help. You can unsubscribe in any email.",
			button: "Confirm email updates",
			done: "Email updates confirmed",
		},
		unsubscribe: {
			description: "Stop emails about this case and remove your address from its update list. This also cancels a pending request.",
			button: "Unsubscribe",
			done: "Email updates stopped",
		},
	},
	de: {
		loading: "Link wird geprüft…",
		invalid: "Dieser Link ist unvollständig. Öffne den vollständigen Link aus deiner E-Mail.",
		expired: "Der Link ist abgelaufen oder wurde bereits verwendet. Falls du noch nicht bestätigt hast, fordere auf der Fallseite einen neuen Link an.",
		error: "Wir konnten deine Auswahl nicht speichern. Bitte versuche es erneut.",
		working: "Auswahl wird gespeichert…",
		confirm: {
			description: "Bestätige nur, wenn du selbst Updates zu diesem Fall angefordert hast. Wir informieren dich ein Jahr lang über bestätigte Abschaltungen, neue Erkenntnisse und Rückfragen. Du kannst dich über jede E-Mail abmelden.",
			button: "E-Mail-Updates bestätigen",
			done: "E-Mail-Updates bestätigt",
		},
		unsubscribe: {
			description: "Du erhältst keine weiteren E-Mails zu diesem Fall. Wir löschen deine Adresse aus dem Verteiler für diesen Fall. Eine offene Anfrage wird ebenfalls storniert.",
			button: "Abmelden",
			done: "E-Mail-Updates beendet",
		},
	},
};

/** Fragments stay out of HTTP requests. Opening a link, including in an email scanner, never changes consent. */
export function NotificationAction({ locale }: { locale: Locale }) {
	const t = copy[locale];
	const [link, setLink] = useState<LinkAction | null>();

	useEffect(() => {
		const read = () => {
			const fragment = window.location.hash;
			if (!fragment) {
				setLink((current) => current ?? null);
				return;
			}
			window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
			setLink(linkAction(fragment));
		};
		read();
		window.addEventListener("hashchange", read);
		return () => window.removeEventListener("hashchange", read);
	}, []);

	if (!link) return <p role="status">{link === undefined ? t.loading : t.invalid}</p>;
	return <Choice key={link.action + link.token} link={link} locale={locale} />;
}

/** When the user opens a different email, the old response belongs to its old button. */
function Choice({ link, locale }: { link: LinkAction; locale: Locale }) {
	const t = copy[locale];
	const action = t[link.action];
	const [state, setState] = useState<"ready" | "working" | "error" | "expired" | "done">("ready");
	const status = useRef<HTMLParagraphElement>(null);

	useEffect(() => {
		if ((state === "done" || state === "expired") && document.activeElement === document.body) status.current?.focus();
	}, [state]);

	async function apply() {
		if (state === "working") return;
		setState("working");
		const result = await postJson<{ ok: boolean }>("/api/notifications", link);
		if (result.ok && result.data?.ok) setState("done");
		else setState(!result.ok && result.error === "expired" ? "expired" : "error");
	}

	return (
		<div className="space-y-4">
			{state !== "done" && state !== "expired" && <>
				<p className="leading-relaxed">{action.description}</p>
				<Button type="button" className="min-h-11 whitespace-normal focus-visible:ring-2 focus-visible:ring-primary aria-disabled:opacity-50"
					aria-disabled={state === "working"} onClick={apply}>{action.button}</Button>
			</>}
			<p role="status" tabIndex={-1} ref={status} className="rounded-sm font-medium empty:hidden focus-visible:outline-2 focus-visible:outline-primary">
				{state === "done" ? action.done : state === "expired" ? t.expired : state === "working" ? t.working : ""}
			</p>
			{state === "error" && <p role="alert" className="text-destructive">{t.error}</p>}
		</div>
	);
}
