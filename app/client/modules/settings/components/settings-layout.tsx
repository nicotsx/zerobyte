import type { ReactNode, Ref } from "react";
import { Card } from "~/client/components/ui/card";
import { Label } from "~/client/components/ui/label";
import { cn } from "~/client/lib/utils";

export function SettingsPage({ children }: { children: ReactNode }) {
	return <div className="mx-auto w-full max-w-5xl space-y-6">{children}</div>;
}

type SettingsSectionProps = {
	title?: string;
	description?: ReactNode;
	action?: ReactNode;
	headingRef?: Ref<HTMLHeadingElement>;
	className?: string;
	contentClassName?: string;
	children: ReactNode;
};

export function SettingsSection({
	title,
	description,
	action,
	headingRef,
	className,
	contentClassName,
	children,
}: SettingsSectionProps) {
	return (
		<Card className={cn("gap-0 p-0", className)}>
			{title && (
				<div className="flex flex-col gap-4 border-b border-border/50 bg-card-header px-6 py-5 sm:flex-row sm:items-center sm:justify-between">
					<div className="min-w-0 space-y-1.5">
						<h2 ref={headingRef} tabIndex={-1} className="font-semibold leading-none outline-none">
							{title}
						</h2>
						{description && (
							<p className="max-w-2xl text-sm text-pretty text-muted-foreground">{description}</p>
						)}
					</div>
					{action && <div className="shrink-0">{action}</div>}
				</div>
			)}

			<div className={cn("@container min-w-0 p-6", contentClassName)}>{children}</div>
		</Card>
	);
}

export function SettingRows({ children }: { children: ReactNode }) {
	return <div className="divide-y divide-border/50">{children}</div>;
}

type SettingRowProps = {
	label: string;
	description?: ReactNode;
	htmlFor?: string;
	children: ReactNode;
};

export function SettingRow({ label, description, htmlFor, children }: SettingRowProps) {
	return (
		<div className="flex flex-col gap-3 py-4 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between sm:gap-8">
			<div className="min-w-0 space-y-1">
				{htmlFor && (
					<Label htmlFor={htmlFor} className="text-sm font-medium">
						{label}
					</Label>
				)}
				{!htmlFor && <p className="text-sm font-medium">{label}</p>}
				{description && <p className="max-w-xl text-sm text-pretty text-muted-foreground">{description}</p>}
			</div>
			<div className="min-w-0 shrink-0">{children}</div>
		</div>
	);
}
