"use client";

import { useState, type FormEvent } from "react";
import Link from "next/link";
import { Lock } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";

export function LoginForm({ nextPath }: { nextPath: string }) {
	const [password, setPassword] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);

	async function onSubmit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		setError(null);
		setBusy(true);
		try {
			const response = await fetch("/api/auth/login", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ password, next: nextPath }),
			});
			const payload = (await response.json().catch(() => ({}))) as { error?: string; redirectTo?: string };
			if (!response.ok) {
				setError(payload.error ?? `Login failed (HTTP ${response.status}).`);
				setBusy(false);
				return;
			}
			window.location.assign(payload.redirectTo ?? nextPath);
		} catch {
			setError("Network error while signing in.");
			setBusy(false);
		}
	}

	return (
		<Card className="w-full max-w-sm">
			<CardHeader className="space-y-1">
				<CardTitle className="flex items-center gap-2 text-xl">
					<Lock className="size-4 text-muted-foreground" />
					Operator Login
				</CardTitle>
				<CardDescription>
					Sign in to access phishing.support operator tools.
				</CardDescription>
			</CardHeader>
			<CardContent>
				<form onSubmit={onSubmit} className="space-y-4">
					<div className="space-y-1.5">
						<label htmlFor="operator-password" className="text-sm font-medium">
							Password
						</label>
						<Input
							id="operator-password"
							name="password"
							type="password"
							autoComplete="current-password"
							autoFocus
							required
							value={password}
							onChange={(event) => setPassword(event.target.value)}
							placeholder="Enter operator password"
							disabled={busy}
						/>
					</div>
					{error && <p className="text-sm text-destructive">{error}</p>}
					<Button type="submit" className="w-full" disabled={busy || !password}>
						{busy ? "Signing in…" : "Sign in"}
					</Button>
					<div className="text-center">
						<Link href="/" className="text-xs text-muted-foreground hover:text-foreground">
							Back to phishing.support
						</Link>
					</div>
				</form>
			</CardContent>
		</Card>
	);
}
