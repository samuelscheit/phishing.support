import { formatUtcDateTime } from "../util/date_time";
/** Small text helpers shared by the German complaint mails and the English evidence archive. */

/** A timestamp as the English archive gives it: minutes, in UTC. */
export function utc(iso: string): string {
	return formatUtcDateTime(iso) ?? iso;
}


const BERLIN = new Intl.DateTimeFormat("de-DE", {
	timeZone: "Europe/Berlin",
	year: "numeric",
	month: "2-digit",
	day: "2-digit",
	hour: "2-digit",
	minute: "2-digit",
});
const BERLIN_DAY = new Intl.DateTimeFormat("de-DE", { timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit" });

/** A timestamp as a German authority reads it: local time in Germany. */
export function germanDateTime(iso: string): string {
	const date = new Date(iso);
	return Number.isNaN(date.getTime()) ? iso : `${BERLIN.format(date)} Uhr`;
}

export function germanDate(iso: string): string {
	const date = new Date(iso);
	return Number.isNaN(date.getTime()) ? iso : BERLIN_DAY.format(date);
}
