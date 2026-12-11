import type { Metadata } from "next";

import { listRedirectorWatches } from "@/lib/abuse/origin/redirector_watch";
import { OperatorPageHeader } from "../OperatorUI";
import { WatchesClient } from "./WatchesClient";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
	title: "Redirector Watches · Operator",
	robots: { index: false, follow: false },
};

export default async function RedirectorWatchesPage() {
	const watches = await listRedirectorWatches();
	return (
		<div className="min-w-0 space-y-5">
			<OperatorPageHeader
				title="Redirector & URL Watches"
				description="Monitor rotating redirectors and campaign links continuously. Manual watches run without requiring a prior phishing report and stay active until removed."
			/>
			<WatchesClient initialWatches={watches} />
		</div>
	);
}
