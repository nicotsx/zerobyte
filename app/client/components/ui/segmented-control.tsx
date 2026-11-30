import { useId } from "react";

import { cn } from "~/client/lib/utils";

type SegmentedControlProps<T extends string> = {
	value: T;
	onValueChange: (value: T) => void;
	options: ReadonlyArray<{ value: T; label: string }>;
	"aria-label": string;
	className?: string;
};

function SegmentedControl<T extends string>({
	value,
	onValueChange,
	options,
	className,
	...props
}: SegmentedControlProps<T>) {
	const name = useId();

	return (
		<div
			role="radiogroup"
			aria-label={props["aria-label"]}
			className={cn("grid auto-cols-fr grid-flow-col gap-1 rounded-sm border border-border p-1", className)}
		>
			{options.map((option) => (
				<label
					key={option.value}
					className="flex cursor-pointer items-center justify-center rounded-[3px] px-2 py-1.5 text-center text-sm text-muted-foreground transition-colors hover:text-foreground has-checked:bg-muted has-checked:font-medium has-checked:text-foreground has-focus-visible:ring-2 has-focus-visible:ring-ring"
				>
					<input
						type="radio"
						className="sr-only"
						name={name}
						checked={option.value === value}
						onChange={() => onValueChange(option.value)}
					/>
					{option.label}
				</label>
			))}
		</div>
	);
}

export { SegmentedControl };
