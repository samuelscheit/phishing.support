"use client";

import type { ReactNode } from "react";
import Link from "next/link";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/util/cn";

export type CasePageTab = {
	value: string;
	label: ReactNode;
	content: ReactNode;
	contentClassName?: string;
	hidden?: boolean;
};

type CaseTabs =
	| { tabs: CasePageTab[]; activeTab: string; onTabChange: (value: string) => void }
	| { tabs?: never; activeTab?: never; onTabChange?: never };

/**
 * Shared page frame for both `/submissions/[id]` and `/campaigns/[id]`:
 * breadcrumb + optional right actions, icon + title + meta + badges,
 * optional alert banner, and the 7/5 grid where the side column leads on
 * narrow screens (`order-first lg:order-none`) and sticks on wide screens.
 */
export function CasePage({
	breadcrumb,
	actions,
	icon,
	title,
	meta,
	badges,
	banner,
	main,
	tabs = [],
	tabsId,
	activeTab,
	onTabChange,
	side,
	className,
	stickySide = false,
}: {
	breadcrumb: { href: string; back: string; current: string };
	actions?: ReactNode;
	icon: ReactNode;
	title: ReactNode;
	meta?: ReactNode;
	badges?: ReactNode;
	banner?: ReactNode;
	main?: ReactNode;
	tabsId?: string;
	side: ReactNode;
	className?: string;
	stickySide?: boolean;
} & CaseTabs) {
	const visibleTabs = tabs.filter((t) => !t.hidden);
	const hasMain = !!main || visibleTabs.length > 0;
	return (
		<div className={cn("space-y-6", className)}>
			<header className="space-y-3">
				<div className="flex items-center justify-between gap-4">
					<nav className="flex min-w-0 items-center gap-2 text-sm" aria-label="Breadcrumb">
						<Link href={breadcrumb.href} className="shrink-0 text-muted-foreground hover:underline">
							{breadcrumb.back}
						</Link>
						<span className="text-muted-foreground">/</span>
						<span className="truncate font-medium">{breadcrumb.current}</span>
					</nav>
					{actions}
				</div>
				<div className="flex flex-wrap items-start justify-between gap-3">
					<div className="min-w-0 space-y-1">
						<h1 className="flex items-center gap-2 text-balance text-xl font-semibold leading-tight tracking-tight sm:text-2xl">
							{icon}
							<span className="min-w-0">{title}</span>
						</h1>
						{meta}
					</div>
					{badges ? <div className="flex flex-wrap items-center gap-2">{badges}</div> : null}
				</div>
			</header>

			{banner}

			<div className={cn("grid items-start gap-6", hasMain && "lg:grid-cols-[minmax(0,7fr)_minmax(0,5fr)]")}>
				{hasMain && (
					<div className="min-w-0 space-y-6">
						{main}
						{visibleTabs.length > 0 ? (
							<Tabs id={tabsId} value={activeTab} onValueChange={onTabChange} className="w-full min-w-0 scroll-mt-6">
								<TabsList className="h-auto max-w-full flex-wrap justify-start">
									{visibleTabs.map((item) => (
										<TabsTrigger key={item.value} value={item.value}>
											{item.label}
										</TabsTrigger>
									))}
								</TabsList>
								{visibleTabs.map((item) => (
									<TabsContent key={item.value} value={item.value} className={cn("mt-4 space-y-4", item.contentClassName)}>
										{item.content}
									</TabsContent>
								))}
							</Tabs>
						) : null}
					</div>
				)}

				<aside className={cn("order-first flex min-w-0 flex-col gap-4 lg:order-none", stickySide && "lg:sticky lg:top-6")}>
					{side}
				</aside>
			</div>
		</div>
	);
}
