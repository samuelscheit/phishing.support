import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { isOperatorRequest } from "@/lib/http/operator_auth";
import { readWorkerHealth } from "@/lib/monitoring/worker_health";
import { Health } from "./Health";

export const dynamic = "force-dynamic";

export default async function HealthPage() {
	if (!isOperatorRequest({ headers: await headers() })) redirect("/login?next=%2Foperator%2Fhealth");
	return <Health health={await readWorkerHealth()} />;
}
