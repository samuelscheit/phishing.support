"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { CheckCircle2, Layers, RotateCcw, Store } from "lucide-react";

import { cn } from "@/lib/util/cn";
import { LogoutButton } from "./LogoutButton";

const NAV_ITEMS = [
	{ href: "/operator/approvals", label: "Approvals", icon: CheckCircle2 },
	{ href: "/operator/campaigns", label: "Campaigns", icon: Layers },
	{ href: "/operator/brands", label: "Brands", icon: Store },
	{ href: "/operator/retries", label: "Retried cases", icon: RotateCcw },
] as const;

export function OperatorNav() {
	const pathname = usePathname();

	return (
		<header className="sticky top-0 z-30 border-b border-border/80 bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/85">
			<div className="mx-auto flex w-full max-w-6xl flex-col sm:h-14 sm:flex-row sm:items-center sm:gap-5 sm:px-4">
				<div className="flex h-12 items-center justify-between px-4 sm:h-auto sm:px-0">
					<Link
						href="/"
						className="flex shrink-0 items-center gap-2 text-sm font-semibold tracking-tight text-foreground transition-opacity hover:opacity-80"
					>
						<span>Phishing Support</span>
						<span className="rounded-md border border-border/80 bg-muted/70 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
							Operator
						</span>
					</Link>
					<div className="sm:hidden">
						<LogoutButton />
					</div>
				</div>

				<span aria-hidden className="hidden h-4 w-px shrink-0 bg-border sm:block" />

				<nav
					aria-label="Operator navigation"
					className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto no-scrollbar border-t border-border/60 px-3 py-1.5 sm:border-t-0 sm:px-0 sm:py-1"
				>
					{NAV_ITEMS.map(({ href, label, icon: Icon }) => {
						const active = pathname === href || pathname.startsWith(`${href}/`);
						return (
							<Link
								key={href}
								href={href}
								aria-current={active ? "page" : undefined}
								className={cn(
									"inline-flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs whitespace-nowrap transition-colors sm:text-sm",
									active
										? "bg-secondary font-medium text-foreground shadow-2xs"
										: "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
								)}
							>
								<Icon className={cn("size-3.5 shrink-0", active ? "text-foreground" : "text-muted-foreground")} />
								{label}
							</Link>
						);
					})}
				</nav>

				<div className="hidden shrink-0 sm:block">
					<LogoutButton />
				</div>
			</div>
		</header>
	);
}
