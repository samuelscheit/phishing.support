import { operatorInbox } from "@/lib/abuse/approval/inbox";
import { ApprovalsClient } from "./ApprovalsClient";

export const dynamic = "force-dynamic";
export const metadata = { title: "Inbox · Operator" };

export default async function ApprovalsPage() {
	return <ApprovalsClient inbox={await operatorInbox()} />;
}
