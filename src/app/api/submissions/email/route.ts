import { NextRequest } from "next/server";
import { handleEmailUpload } from "@/lib/submissions/email_upload";

export async function POST(req: NextRequest) {
	return handleEmailUpload(req);
}
