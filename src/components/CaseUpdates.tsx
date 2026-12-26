"use client";

import { ChevronDown, Mail } from "lucide-react";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { postJson } from "@/lib/http/client";
import type { Locale } from "@/lib/i18n/locale";

const copy = {
	en: {
		title: "Email updates for this case",
		optional: "Optional",
		help: "We’ll email you about verified removals, changes to our findings and requests for more information.",
		email: "Email address",
		privacy: "Your address stays private. Updates last one year. You can unsubscribe in any email.",
		consent: "I want updates for this case after I verify my address.",
		submit: "Send verification link",
		sending: "Requesting link…",
		sent: "Check your inbox if this is a new request. We send at most one verification link per case each day. The link expires in 24 hours.",
		error: "We couldn’t request a link. Check your email address and try again later.",
	},
	de: {
		title: "E-Mails zu diesem Fall",
		optional: "Optional",
		help: "Wir informieren dich über bestätigte Abschaltungen, neue Erkenntnisse und Rückfragen.",
		email: "E-Mail-Adresse",
		privacy: "Deine Adresse bleibt privat. Du erhältst ein Jahr lang Updates und kannst dich über jede E-Mail abmelden.",
		consent: "Ich möchte nach Bestätigung meiner Adresse Updates zu diesem Fall erhalten.",
		submit: "Bestätigungslink anfordern",
		sending: "Link wird angefordert…",
		sent: "Schau bei einer neuen Anfrage in dein Postfach. Wir senden pro Fall höchstens einen Bestätigungslink am Tag. Er ist 24 Stunden gültig.",
		error: "Der Link konnte nicht angefordert werden. Prüfe deine Adresse und versuche es später erneut.",
	},
};

/** Always starts empty. No address or subscription state comes from the public case. */
export function CaseUpdates({ submissionId, locale = "en" }: { submissionId: string; locale?: Locale }) {
	return <UpdateForm key={submissionId} submissionId={submissionId} locale={locale} />;
}

function UpdateForm({ submissionId, locale }: { submissionId: string; locale: Locale }) {
	const t = copy[locale];
	const id = useId();
	const address = useRef<HTMLInputElement>(null);
	const status = useRef<HTMLParagraphElement>(null);
	const [state, setState] = useState<"ready" | "pending" | "sent" | "error">("ready");
	const pending = state === "pending";

	useEffect(() => {
		if (document.activeElement !== document.body) return;
		if (state === "sent") status.current?.focus();
		if (state === "error") address.current?.focus();
	}, [state]);

	async function request(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (pending) return;
		const form = event.currentTarget;
		const fields = new FormData(form);
		setState("pending");
		const result = await postJson<{ ok: boolean }>("/api/notifications", {
			action: "request", submissionId, locale, email: fields.get("email"), consent: fields.has("consent"),
		});
		if (result.ok && result.data?.ok) {
			form.reset();
			setState("sent");
		} else {
			setState("error");
		}
	}

	return (
		<details lang={locale} className="group min-w-0 rounded-lg border bg-card text-sm">
			<summary className="flex min-h-12 cursor-pointer list-none items-center gap-2 rounded-lg px-4 py-3 focus-visible:outline-2 focus-visible:outline-primary [&::-webkit-details-marker]:hidden">
				<Mail aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
				<span className="flex-1 font-medium">{t.title}</span>
				<span className="text-xs text-muted-foreground">{t.optional}</span>
				<ChevronDown aria-hidden="true" className="size-4 shrink-0 text-muted-foreground group-open:rotate-180" />
			</summary>
			<form action="/api/notifications" method="post" className="space-y-3 border-t p-4" onSubmit={request} onChange={() => !pending && setState("ready")}>
				<p className="leading-relaxed">{t.help}</p>
				<div className="space-y-1.5">
					<Label htmlFor={id}>{t.email}</Label>
					<Input id={id} ref={address} type="email" name="email" autoComplete="email" maxLength={254} required disabled={pending}
						aria-describedby={state === "error" ? `${id}-privacy ${id}-error` : `${id}-privacy`} className="h-10 focus-visible:ring-2 focus-visible:ring-primary" />
					<p className="text-xs leading-relaxed text-muted-foreground" id={`${id}-privacy`}>{t.privacy}</p>
				</div>
				<div className="flex items-start gap-2">
					<input type="checkbox" name="consent" id={`${id}-consent`} required disabled={pending}
						className="mt-0.5 size-4 shrink-0 cursor-pointer accent-primary focus-visible:outline-2 focus-visible:outline-primary" />
					<Label htmlFor={`${id}-consent`} className="cursor-pointer font-normal leading-5">{t.consent}</Label>
				</div>
				<Button type="submit" variant="outline" disabled={pending} className="min-h-10 whitespace-normal focus-visible:ring-2 focus-visible:ring-primary">
					{pending ? t.sending : t.submit}
				</Button>
				<p role="status" ref={status} tabIndex={-1} className="rounded-sm leading-relaxed empty:hidden focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-primary">
					{state === "sent" ? t.sent : pending ? t.sending : ""}
				</p>
				{state === "error" && <p role="alert" id={`${id}-error`} className="text-destructive">{t.error}</p>}
			</form>
		</details>
	);
}
