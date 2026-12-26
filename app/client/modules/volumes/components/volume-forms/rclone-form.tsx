import type { UseFormReturn } from "react-hook-form";
import { RcloneFields } from "~/client/components/rclone-fields";
import type { FormValues } from "../create-volume-form";
import {
	FormControl,
	FormDescription,
	FormField,
	FormItem,
	FormLabel,
	FormMessage,
} from "../../../../components/ui/form";
import { Input } from "../../../../components/ui/input";
import { useSystemInfo } from "~/client/hooks/use-system-info";

type Props = {
	form: UseFormReturn<FormValues>;
};

export const RcloneForm = ({ form }: Props) => {
	const { capabilities } = useSystemInfo();

	return (
		<RcloneFields enabled={capabilities.rclone}>
			<FormField
				control={form.control}
				name="path"
				render={({ field }) => (
					<FormItem>
						<FormLabel>Path</FormLabel>
						<FormControl>
							<Input placeholder="/" {...field} />
						</FormControl>
						<FormDescription>Path on the remote to mount. Use "/" for the root.</FormDescription>
						<FormMessage />
					</FormItem>
				)}
			/>
			<FormField
				control={form.control}
				name="readOnly"
				defaultValue={false}
				render={({ field }) => (
					<FormItem>
						<FormLabel>Read-only Mode</FormLabel>
						<FormControl>
							<div className="flex items-center space-x-2">
								<input
									type="checkbox"
									aria-label="Mount source as read-only"
									checked={field.value ?? false}
									onChange={(e) => field.onChange(e.target.checked)}
									className="rounded border-gray-300"
								/>
								<span className="text-sm">Mount source as read-only</span>
							</div>
						</FormControl>
						<FormDescription>
							Prevent any modifications to the source. Recommended for sensitive data.
						</FormDescription>
						<FormMessage />
					</FormItem>
				)}
			/>
		</RcloneFields>
	);
};
