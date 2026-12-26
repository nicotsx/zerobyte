import { useQuery } from "@tanstack/react-query";
import { ExternalLink } from "lucide-react";
import type { ReactNode } from "react";
import { useFormContext } from "react-hook-form";
import { listRcloneRemotesOptions } from "~/client/api-client/@tanstack/react-query.gen";
import { Alert, AlertAction, AlertContent, AlertDescription, AlertTitle } from "./ui/alert";
import { Button } from "./ui/button";
import { FormControl, FormDescription, FormField, FormItem, FormLabel, FormMessage } from "./ui/form";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select";

type Props = {
	enabled?: boolean;
	children: ReactNode;
};

export const RcloneFields = ({ enabled = true, children }: Props) => {
	const { control } = useFormContext<{ remote: string }>();
	const remotes = useQuery({ ...listRcloneRemotesOptions(), enabled });

	if (remotes.isError && !remotes.data?.length) {
		return (
			<Alert variant="warning">
				<AlertContent>
					<AlertTitle>Unable to load rclone remotes</AlertTitle>
					<AlertDescription>Try again to refresh the list of remotes.</AlertDescription>
				</AlertContent>
				<AlertAction>
					<Button
						type="button"
						variant="outline"
						size="sm"
						loading={remotes.isFetching}
						onClick={() => void remotes.refetch()}
					>
						Retry
					</Button>
				</AlertAction>
			</Alert>
		);
	}

	if (remotes.data?.length === 0) {
		return (
			<Alert>
				<AlertTitle>No rclone remotes configured</AlertTitle>
				<AlertDescription className="space-y-2">
					<p>To use rclone, configure remotes on your host system.</p>
					<a
						href="https://rclone.org/docs/"
						target="_blank"
						rel="noopener noreferrer"
						className="text-foreground underline underline-offset-4 inline-flex items-center gap-1"
					>
						View rclone documentation
						<ExternalLink className="w-3 h-3" />
					</a>
				</AlertDescription>
			</Alert>
		);
	}

	return (
		<>
			<FormField
				control={control}
				name="remote"
				render={({ field }) => (
					<FormItem>
						<FormLabel>Remote</FormLabel>
						<Select disabled={remotes.isPending} onValueChange={field.onChange} value={field.value ?? ""}>
							<FormControl>
								<SelectTrigger>
									<SelectValue
										placeholder={
											remotes.isPending ? "Loading remotes..." : "Select an rclone remote"
										}
									/>
								</SelectTrigger>
							</FormControl>
							<SelectContent>
								{remotes.data?.map((remote) => (
									<SelectItem key={remote.name} value={remote.name}>
										{remote.name} ({remote.type})
									</SelectItem>
								))}
							</SelectContent>
						</Select>
						<FormDescription>Select the rclone remote configured on your host system.</FormDescription>
						<FormMessage />
					</FormItem>
				)}
			/>
			{children}
		</>
	);
};
