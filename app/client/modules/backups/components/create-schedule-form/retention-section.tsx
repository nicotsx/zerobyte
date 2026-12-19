import { retentionCounts } from "../../lib/retention";
import { FormControl, FormDescription, FormField, FormItem, FormLabel, FormMessage } from "~/client/components/ui/form";
import { Input } from "~/client/components/ui/input";
import type { UseFormReturn } from "react-hook-form";
import type { InternalFormValues } from "./types";

type RetentionSectionProps = {
	form: UseFormReturn<InternalFormValues>;
};

export const RetentionSection = ({ form }: RetentionSectionProps) => {
	return (
		<>
			{retentionCounts.map(({ key, period, placeholder }) => (
				<FormField
					key={key}
					control={form.control}
					name={`retentionPolicy.${key}`}
					render={({ field }) => (
						<FormItem>
							<FormLabel>{key === "keepLast" ? "Keep last N snapshots" : `Keep ${period}`}</FormLabel>
							<FormControl>
								<Input
									{...field}
									type="number"
									min={0}
									placeholder={placeholder}
									value={field.value ?? ""}
								/>
							</FormControl>
							<FormDescription>
								{key === "keepLast"
									? "Keep the N most recent snapshots."
									: `Keep the last N ${period} snapshots.`}
							</FormDescription>
							<FormMessage />
						</FormItem>
					)}
				/>
			))}
			<FormField
				control={form.control}
				name="retentionPolicy.keepWithinDuration"
				render={({ field }) => (
					<FormItem>
						<FormLabel>Keep within duration</FormLabel>
						<FormControl>
							<Input {...field} placeholder="e.g., 90d or 1y6m" value={field.value ?? ""} />
						</FormControl>
						<FormDescription>
							Keep every snapshot made within this time before the latest snapshot. Recommended for
							append-only repositories, where forged snapshots can displace those kept by the other rules.
						</FormDescription>
						<FormMessage />
					</FormItem>
				)}
			/>
		</>
	);
};
