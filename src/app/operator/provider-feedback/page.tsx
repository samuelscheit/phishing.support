import { headers } from "next/headers";
import { redirect } from "next/navigation";

import { isOperatorRequest } from "@/lib/http/operator_auth";
import { getProviderFeedback, type FeedbackParams } from "@/lib/provider_stats/feedback/review";
import { Review } from "./Review";

export const dynamic = "force-dynamic";

export default async function ProviderFeedbackPage({ searchParams }: { searchParams: Promise<FeedbackParams> }) {
	if (!isOperatorRequest({ headers: await headers() })) redirect("/login");
	const now = new Date();
	return <Review review={await getProviderFeedback(await searchParams, now)} now={now} />;
}
