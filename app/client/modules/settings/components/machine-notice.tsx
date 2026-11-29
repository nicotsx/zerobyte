import { Children, type ReactNode } from "react";
import { cn } from "~/client/lib/utils";

const toneStyles = {
	info: "[--notice-accent:var(--alert-info)]",
	warning: "[--notice-accent:var(--alert-warning)]",
	error: "[--notice-accent:var(--alert-error)]",
	success: "[--notice-accent:var(--alert-success)]",
} as const;

export type MachineNoticeTone = keyof typeof toneStyles;

/**
 * Inline callout for something that needs the operator's attention on a machine.
 * Unlike `Alert`, it has no `alert` role: rows re-render on every poll and must not re-announce.
 */
export function MachineNotice({
	tone,
	icon,
	title,
	action,
	children,
	className,
}: {
	tone: MachineNoticeTone;
	icon: ReactNode;
	title: ReactNode;
	action?: ReactNode;
	children?: ReactNode;
	className?: string;
}) {
	// Callers pass conditional paragraphs, so `children` can be an array of `false` with nothing to show.
	const hasDescription = Children.toArray(children).length > 0;

	return (
		<div
			className={cn(
				"flex min-w-0 flex-col gap-3 rounded-[2px] border border-alert-border border-l-2 border-l-(--notice-accent) bg-alert-surface px-3.5 py-3 text-xs sm:flex-row sm:items-center",
				toneStyles[tone],
				className,
			)}
		>
			<div className="flex min-w-0 flex-1 items-start gap-2.5">
				<span
					className="flex h-lh shrink-0 items-center text-[13px] leading-snug text-(--notice-accent) [&>svg]:size-3.5"
					aria-hidden="true"
				>
					{icon}
				</span>
				<div className="min-w-0 space-y-1">
					<p className="text-[13px] font-semibold leading-snug text-foreground">{title}</p>
					{hasDescription && (
						<div className="space-y-1 leading-relaxed text-muted-foreground [&_code]:font-mono [&_code]:text-foreground">
							{children}
						</div>
					)}
				</div>
			</div>
			{action && <div className="flex shrink-0 items-center gap-2 pl-6 sm:pl-0">{action}</div>}
		</div>
	);
}
