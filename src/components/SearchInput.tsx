"use client";

import { useEffect, useRef } from "react";
import { Search, X } from "lucide-react";

import { cn } from "@/lib/util/cn";

type SearchInputProps = {
	value: string;
	onChange: (value: string) => void;
	placeholder?: string;
	ariaLabel?: string;
	/** Enable pressing `/` outside form fields to focus this input. */
	shortcut?: boolean;
	/** Visual treatment: `default` for operator toolbars, `subtle` for public pages. */
	variant?: "default" | "subtle";
	className?: string;
};

function isEditableElement(target: EventTarget | null): boolean {
	if (!(target instanceof HTMLElement)) return false;
	const tag = target.tagName;
	return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

/** Clean, subtle search input with clear button and optional `/` focus shortcut. */
export function SearchInput({
	value,
	onChange,
	placeholder = "Search…",
	ariaLabel,
	shortcut = false,
	variant = "default",
	className,
}: SearchInputProps) {
	const inputRef = useRef<HTMLInputElement>(null);

	useEffect(() => {
		if (!shortcut) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return;
			if (isEditableElement(event.target)) return;
			event.preventDefault();
			inputRef.current?.focus();
			inputRef.current?.select();
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [shortcut]);

	const clear = () => {
		onChange("");
		inputRef.current?.focus();
	};

	return (
		<div
			className={cn(
				"group relative flex h-9 min-w-0 items-center transition-colors",
				variant === "subtle"
					? "rounded-full border border-border/80 bg-muted/35 hover:border-border hover:bg-muted/50 focus-within:border-ring/60 focus-within:bg-background focus-within:ring-2 focus-within:ring-ring/20"
					: "rounded-lg border border-input bg-background shadow-2xs hover:border-foreground/20 focus-within:border-ring/60 focus-within:ring-2 focus-within:ring-ring/20",
				className,
			)}
		>
			<Search
				aria-hidden
				className="pointer-events-none ml-3 size-3.5 shrink-0 text-muted-foreground/80 transition-colors group-focus-within:text-foreground"
			/>
			<input
				ref={inputRef}
				type="search"
				value={value}
				onChange={(event) => onChange(event.target.value)}
				onKeyDown={(event) => {
					if (event.key === "Escape") {
						if (value) {
							event.preventDefault();
							onChange("");
						} else {
							inputRef.current?.blur();
						}
					}
				}}
				placeholder={placeholder}
				aria-label={ariaLabel ?? placeholder}
				spellCheck={false}
				className="h-full w-full min-w-0 bg-transparent px-2 text-sm text-foreground placeholder:text-muted-foreground/75 focus:outline-none [&::-webkit-search-cancel-button]:hidden"
			/>
			{value ? (
				<button
					type="button"
					onClick={clear}
					aria-label="Clear search"
					className="mr-1.5 inline-flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
				>
					<X className="size-3.5" />
				</button>
			) : shortcut ? (
				<kbd
					aria-hidden
					className="pointer-events-none mr-2.5 hidden shrink-0 select-none items-center rounded border border-border/80 bg-muted/60 px-1.5 py-0.5 font-mono text-[10px] font-medium leading-none text-muted-foreground sm:inline-flex group-focus-within:hidden"
				>
					/
				</kbd>
			) : null}
		</div>
	);
}
