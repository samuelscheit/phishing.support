import { ROLE_LABEL } from "@/components/provider_stats/labels";
import type { SelectedGroup } from "@/lib/provider_stats/feedback/review";
import type { RequestTopic } from "@/lib/provider_stats/feedback/topics";

export const feedbackPath = "/operator/provider-feedback";
export const selectClass = "h-9 w-full min-w-0 rounded-md border border-input bg-background px-2 text-sm font-normal shadow-sm focus-visible:ring-2 focus-visible:ring-ring";

export function groupLabel(group: SelectedGroup["group"]) {
	const channel = group.channel === "email" ? "Email" : "Provider submission";
	return [group.provider, ROLE_LABEL[group.role], channel, group.allegation, group.targetType.replaceAll("_", " ")].join(" · ");
}

export const topicLabel: Record<RequestTopic, string> = {
	screenshot: "Screenshot",
	url: "URL or link",
	email: "Original email or headers",
	steps: "Steps to reproduce or browser details",
	time: "Date or time",
	technical: "Logs, IP address or file hash",
	other: "Unspecified or unrecognized",
};

/** Only carry validated filters into links. Selecting a different subset starts on page one. */
export function casesHref(selected: SelectedGroup, { show = selected.show, period = selected.period, page = 1 } = {}) {
	const query = new URLSearchParams({ group: selected.group.id });
	if (selected.change) query.set("change", selected.change);
	if (period !== "all") query.set("period", period);
	if (show !== "all") query.set("show", show);
	if (page > 1) query.set("page", String(page));
	return `${feedbackPath}?${query}#cases`;
}
