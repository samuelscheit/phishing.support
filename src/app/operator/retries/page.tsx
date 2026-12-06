import { listRetryHistory } from "@/lib/submissions/retry_history";
import { RetriesClient, type SerializedRetryHistoryEntry } from "./RetriesClient";

export const dynamic = "force-dynamic";

export default async function RetriedCasesPage() {
	const retries = await listRetryHistory();
	const serialized: SerializedRetryHistoryEntry[] = retries.map((retry) => ({
		...retry,
		retriedAt: retry.retriedAt.toISOString(),
	}));
	return <RetriesClient retries={serialized} />;
}
