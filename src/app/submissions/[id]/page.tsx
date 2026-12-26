import type { Metadata } from "next";
import { getPublicCase } from "@/lib/submissions/site_corrections";
import { getWebsiteReceipt } from "@/lib/submissions/website";
import { withoutBackendSecrets } from "@/lib/exfiltration/secrets";
import { getSubmissionDetails } from "@/lib/submissions/details";
import { notFound } from "next/navigation";
import { SubmissionPageClient } from "./SubmissionPageClient";
import { submissionSeo } from "@/lib/seo/submission";
import { requestLocale } from "@/lib/i18n/server";

export const dynamic = "force-dynamic";

type SubmissionPageProps = { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> };

export async function generateMetadata({ params, searchParams }: SubmissionPageProps): Promise<Metadata> {
	// A receipt can concern an unvisited path on a site with a different case verdict.
	if ((await searchParams).receipt !== undefined) {
		const title = "Website submission receipt";
		const description = "See which address was checked and what happens next.";
		return {
			title, description, robots: { index: false, follow: false },
			openGraph: { title, description, images: ["/opengraph-image"] },
			twitter: { title, description, images: ["/twitter-image"] },
		};
	}

	const submission = await getPublicCase((await params).id);
	if (!submission) {
		return {
			title: "Submission not found",
			robots: { index: false, follow: false },
		};
	}

	const { title, description, indexable } = submissionSeo(submission);
	const path = `/submissions/${submission.id.toString()}`;
	return {
		title,
		description,
		alternates: { canonical: path },
		openGraph: { type: "article", url: path, title, description, publishedTime: submission.createdAt.toISOString() },
		// The page shows the phishing URLs it analyzed as text; it links to none of them.
		robots: indexable ? { index: true, follow: true } : { index: false, follow: false },
	};
}

export default async function SubmissionPage({ params, searchParams }: SubmissionPageProps) {
	const { id } = await params;
	const { receipt: requested, lang } = await searchParams;
	const receipt = typeof requested === "string" && requested ? await getWebsiteReceipt(id, requested) : undefined;
	if (requested !== undefined && !receipt) notFound();
	const visitId = receipt?.visitSubmissionId?.toString() ?? id;
	const initialSubmission = await getSubmissionDetails(visitId);
	if (!initialSubmission) notFound();

	return <SubmissionPageClient key={visitId} id={visitId} receipt={withoutBackendSecrets(receipt)} initialSubmission={initialSubmission} locale={await requestLocale(lang)} />;
}
