import type { UseFormReturn } from "react-hook-form";
import { RcloneFields } from "~/client/components/rclone-fields";
import {
	FormControl,
	FormDescription,
	FormField,
	FormItem,
	FormLabel,
	FormMessage,
} from "../../../../components/ui/form";
import { Input } from "../../../../components/ui/input";
import type { RepositoryFormValues } from "../create-repository-form";

type Props = {
	form: UseFormReturn<RepositoryFormValues>;
};

export const RcloneRepositoryForm = ({ form }: Props) => {
	return (
		<RcloneFields>
			<FormField
				control={form.control}
				name="path"
				render={({ field }) => (
					<FormItem>
						<FormLabel>Path</FormLabel>
						<FormControl>
							<Input placeholder="backups/zerobyte" {...field} />
						</FormControl>
						<FormDescription>Path within the remote where backups will be stored.</FormDescription>
						<FormMessage />
					</FormItem>
				)}
			/>
		</RcloneFields>
	);
};
