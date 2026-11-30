import { createContext, useContext, useId, type ReactNode } from "react";
import { AlertTriangle } from "lucide-react";

import { cn } from "~/client/lib/utils";

type RadioCardGroupContext = {
	name: string;
	value: string | null;
	onValueChange: (value: string) => void;
};

const GroupContext = createContext<RadioCardGroupContext | null>(null);

type RadioCardGroupProps<T extends string> = {
	value: T | null;
	onValueChange: (value: T) => void;
	"aria-label": string;
	className?: string;
	children: ReactNode;
};

function RadioCardGroup<T extends string>({
	value,
	onValueChange,
	className,
	children,
	...props
}: RadioCardGroupProps<T>) {
	const name = useId();

	return (
		<GroupContext.Provider value={{ name, value, onValueChange: onValueChange as (value: string) => void }}>
			<div role="radiogroup" aria-label={props["aria-label"]} className={cn("grid gap-2", className)}>
				{children}
			</div>
		</GroupContext.Provider>
	);
}

type RadioCardProps = {
	value: string;
	title: ReactNode;
	description?: ReactNode;
	icon?: ReactNode;
	/** Disables the option and replaces its description with the reason. */
	unavailableReason?: string | null;
	/** Rendered inside the card, below the option, for controls that belong to it. */
	children?: ReactNode;
};

function RadioCard({ value, title, description, icon, unavailableReason = null, children }: RadioCardProps) {
	const group = useContext(GroupContext);
	if (!group) throw new Error("RadioCard must be used within a RadioCardGroup");

	const titleId = useId();
	const descriptionId = useId();

	const checked = group.value === value;
	const disabled = unavailableReason !== null;

	return (
		<div
			data-state={checked ? "checked" : "unchecked"}
			className={cn("rounded-sm border border-border transition-colors", {
				"border-foreground/45 bg-muted/40": checked,
				"hover:border-foreground/25 hover:bg-muted/20": !checked && !disabled,
				"border-dashed": disabled,
			})}
		>
			<label className={cn("block space-y-1.5 px-4 py-3.5", disabled ? "cursor-not-allowed" : "cursor-pointer")}>
				<span className="flex items-center gap-3">
					<input
						type="radio"
						className="peer sr-only"
						name={group.name}
						checked={checked}
						disabled={disabled}
						onChange={() => group.onValueChange(value)}
						aria-labelledby={titleId}
						aria-describedby={descriptionId}
					/>
					<span
						aria-hidden="true"
						className="flex size-4 shrink-0 items-center justify-center rounded-full border border-muted-foreground/70 transition-colors peer-checked:border-strong-accent peer-focus-visible:ring-2 peer-focus-visible:ring-ring peer-focus-visible:ring-offset-2 peer-focus-visible:ring-offset-background peer-disabled:opacity-40"
					>
						<span className={cn("size-2 rounded-full bg-strong-accent", { hidden: !checked })} />
					</span>
					<span
						id={titleId}
						className={cn("min-w-0 flex-1 text-sm font-medium leading-5", {
							"text-muted-foreground": disabled,
						})}
					>
						{title}
					</span>
					{disabled && <AlertTriangle aria-hidden="true" className="size-4 shrink-0 text-alert-warning" />}
					{!disabled && icon && (
						<span
							aria-hidden="true"
							className={cn("shrink-0 text-muted-foreground [&_svg]:size-4", {
								"text-foreground": checked,
							})}
						>
							{icon}
						</span>
					)}
				</span>

				<span id={descriptionId} className="wrap-break-word block text-sm leading-5 text-muted-foreground">
					{disabled ? unavailableReason : description}
				</span>
			</label>

			{children && <div className="border-t border-border px-4 py-4">{children}</div>}
		</div>
	);
}

export { RadioCardGroup, RadioCard };
