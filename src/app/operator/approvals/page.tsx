import { Card, CardContent } from "@/components/ui/card";
import { listDraftedMails } from "@/lib/abuse/approval/drafted_mail";
import { listMalwareProofHolds } from "@/lib/abuse/approval/malware_proof";
import { openEscalationSteps, upcomingEscalationSteps } from "@/lib/abuse/escalation/manual";
import { ApprovalsClient } from "./ApprovalsClient";

export const dynamic = "force-dynamic";

/** Everything that waits on the operator: held malware reports awaiting third-party proof, drafted mails nothing sends on its own, escalation steps only a person can take, and the escalation steps coming up. */
export default async function ApprovalsPage() {
	const now = new Date();
	const [malwareHolds, mails, steps, upcoming] = await Promise.all([listMalwareProofHolds(), listDraftedMails(), openEscalationSteps(), upcomingEscalationSteps(now)]);
	return (
		<div className="space-y-6">
			<div className="space-y-1">
				<h1 className="text-2xl font-semibold tracking-tight">Approvals</h1>
				<p className="text-sm text-muted-foreground">Download-based malware reports without a third-party malicious verdict wait here until a scanner confirms them or you bypass the gate; mails to authorities, oversight bodies and BGP-connected networks wait until you approve them, steps only you can take wait until you settle them, and upcoming escalation steps can be sent early or skipped.</p>
			</div>
			{malwareHolds.length === 0 && mails.length === 0 && steps.length === 0 && upcoming.length === 0
				? <Card><CardContent className="py-10 text-center text-sm text-muted-foreground">Nothing waits for you.</CardContent></Card>
				: <ApprovalsClient malwareHolds={malwareHolds} mails={mails} steps={steps} upcoming={upcoming} now={now.toISOString()} />}
		</div>
	);
}
