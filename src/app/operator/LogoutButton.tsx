"use client";

import { useState } from "react";
import { LogOut } from "lucide-react";

import { Button } from "@/components/ui/button";

export function LogoutButton() {
	const [busy, setBusy] = useState(false);

	async function onLogout() {
		setBusy(true);
		try {
			await fetch("/api/auth/logout", { method: "POST" });
		} finally {
			window.location.assign("/login");
		}
	}

	return (
		<Button
			type="button"
			variant="ghost"
			size="sm"
			onClick={onLogout}
			aria-label="Sign out"
			disabled={busy}
			className="h-8 gap-1.5 px-2.5 text-muted-foreground hover:text-foreground"
		>
			<LogOut className="size-3.5" />
			<span className="hidden sm:inline">Sign out</span>
		</Button>
	);
}
