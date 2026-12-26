import type { Locale } from "../i18n/locale";
import { absoluteUrl } from "../seo/site";

/** Shared by the email writer, browser and POST handler. Only the fragment holds the secret. */
export const linkActions = ["confirm", "unsubscribe"] as const;
export const tokenPattern = /^[\w-]{43}$/;
export type LinkAction = { action: (typeof linkActions)[number]; token: string };

export function notificationLink(locale: Locale, action: LinkAction["action"], token: string) {
	return absoluteUrl(`/notifications?lang=${locale}#${action}=${token}`);
}

export function linkAction(fragment: string): LinkAction | null {
	const action = linkActions.find((name) => fragment.startsWith(`#${name}=`));
	if (!action) return null;
	const token = fragment.slice(action.length + 2);
	return tokenPattern.test(token) ? { action, token } : null;
}
