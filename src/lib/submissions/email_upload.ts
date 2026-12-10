import { NextResponse } from "next/server";
import { createEmailSubmissionFromEml, type EmailSubmissionOptions } from "@/lib/submissions/email";
import { getReporterMetadata } from "@/lib/http/reporter_metadata";

export type EmailUploadEntry =
	| { name: string; stream_id: string }
	| { name: string; error: string };

type CreateEmailSubmission = (emlContent: string, options?: EmailSubmissionOptions) => Promise<bigint>;

function extractUploadedFiles(formData: FormData): File[] {
	const entries = [...formData.getAll("files"), ...formData.getAll("file")];
	return entries.filter((entry): entry is File => entry instanceof File);
}

export async function handleEmailUpload(
	req: Request,
	createSubmission: CreateEmailSubmission = createEmailSubmissionFromEml,
): Promise<NextResponse> {
	try {
		const formData = await req.formData();
		const files = extractUploadedFiles(formData);

		if (files.length === 0) {
			return NextResponse.json({ error: "No file uploaded" }, { status: 400 });
		}

		const reporter = await getReporterMetadata(req);
		const submissions: EmailUploadEntry[] = [];
		let emptyCount = 0;

		for (const file of files) {
			const bytes = await file.arrayBuffer();
			const buffer = Buffer.from(bytes);
			const emlContent = buffer.toString("utf-8");

			if (emlContent.trim().length === 0) {
				emptyCount++;
				submissions.push({ name: file.name, error: "Email file is empty" });
				continue;
			}

			try {
				console.log("Email submission received, name:", file.name, "size:", buffer.length);
				const streamId = await createSubmission(emlContent, { source: "web-upload", ...reporter });
				submissions.push({ name: file.name, stream_id: streamId.toString() });
			} catch (err) {
				console.error("Submission error for", file.name, err);
				submissions.push({ name: file.name, error: "Failed to create submission" });
			}
		}

		const firstSuccess = submissions.find((entry): entry is { name: string; stream_id: string } => "stream_id" in entry);
		if (!firstSuccess) {
			const allEmpty = emptyCount === submissions.length;
			const only = submissions.length === 1 ? submissions[0] : undefined;
			const error =
				only && "error" in only
					? only.error
					: allEmpty
						? "All uploaded email files are empty"
						: "Failed to create email submissions";
			return NextResponse.json({ error, submissions }, { status: allEmpty ? 400 : 500 });
		}

		return NextResponse.json({ stream_id: firstSuccess.stream_id, submissions });
	} catch (err) {
		console.error("Submission error:", err);
		return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
	}
}
