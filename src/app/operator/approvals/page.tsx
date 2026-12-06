import { listDraftedMails } from "@/lib/abuse/approval/drafted_mail";
import { listMalwareProofHolds } from "@/lib/abuse/approval/malware_proof";
import { openEscalationSteps, upcomingEscalationSteps } from "@/lib/abuse/escalation/manual";
import { OperatorPageHeader } from "../OperatorUI";
import { ApprovalsClient } from "./ApprovalsClient";

export const dynamic = "force-dynamic";

/** Everything that waits on the operator: held malware reports awaiting third-party proof, drafted mails nothing sends on its own, escalation steps only a person can take, and the escalation steps coming up. */
export default async function ApprovalsPage() {
	const now = new Date();
	const [malwareHolds, mails, steps, upcoming] = await Promise.all([
		listMalwareProofHolds(),
		listDraftedMails(),
		openEscalationSteps(),
		upcomingEscalationSteps(now),
	]);
	const total = malwareHolds.length + mails.length + steps.length + upcoming.length;

	return (
		<div className="min-w-0 space-y-5">
			<OperatorPageHeader
				title="Approvals"
				description="Review held malware reports, approve drafted mails, and settle manual or upcoming escalation steps."
			/>
			{total === 0 ? (
				<div className="rounded-xl border border-dashed bg-background py-12 text-center text-sm text-muted-foreground">
					Nothing is waiting for approval.
				</div>
			) : (
				<ApprovalsClient
					malwareHolds={malwareHolds}
					mails={mails}
					steps={steps}
					upcoming={upcoming}
					now={now.toISOString()}
				/>
			)}
		</div>
	);
}
