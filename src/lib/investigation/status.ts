import { SubmissionsEntity } from "../db/entities/submissions";
import type { WebsiteSubmissionData } from "../db/schema";

/** Record where a website case's pre-report investigation stands; it never changes the verdict. */
export async function setInvestigationStatus(
	submissionId: bigint,
	investigation: WebsiteSubmissionData["investigation"],
): Promise<void> {
	const submission = await SubmissionsEntity.get(submissionId);
	if (submission?.data.kind !== "website") return;
	let infoUpdate: { info: string } | undefined;
	if (
		submission.info &&
		submission.info.includes("is being collected before the report is sent.") &&
		(investigation?.status === "completed" || investigation?.status === "failed")
	) {
		const replacement =
			investigation.status === "completed"
				? "was collected and the report has been sent."
				: "finished with partial results and the report has been sent.";
		infoUpdate = { info: submission.info.replaceAll("is being collected before the report is sent.", replacement) };
	}
	await SubmissionsEntity.update(submissionId, {
		...infoUpdate,
		data: {
			kind: "website",
			website: { ...submission.data.website, investigation },
		},
	});
}
