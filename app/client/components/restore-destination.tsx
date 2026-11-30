import type { ReactElement, ReactNode } from "react";
import { ExternalLink, FolderInput, Server, Undo2, type LucideIcon } from "lucide-react";
import type { GetSnapshotDetailsResponse } from "~/client/api-client";
import { RadioCard, RadioCardGroup } from "~/client/components/ui/radio-card";

export type RestoreDestinationId = "original" | "sourceFolder" | "serverFolder";

type RestorePlan = GetSnapshotDetailsResponse["restore"];

export type RestoreDestinationOption = {
	id: RestoreDestinationId;
	title: string;
	description: string;
	unavailableReason: string | ReactElement | null;
	needsSourceSetup: boolean;
};

const getOriginalOption = ({
	serverOriginalLocationUnavailableReason,
	sourceMachine,
}: RestorePlan): RestoreDestinationOption => {
	const base = { id: "original" as const, title: "Original location", needsSourceSetup: false };

	if (sourceMachine.status === "available") {
		return {
			...base,
			description: `Put the files back where they were backed up from on ${sourceMachine.name}.`,
			unavailableReason: sourceMachine.originalLocationUnavailableReason,
		};
	}

	if (sourceMachine.name || sourceMachine.needsSetup) {
		return {
			...base,
			description: "Put the files back where they were backed up from on the source machine.",
			unavailableReason: sourceMachine.reason,
			needsSourceSetup: sourceMachine.needsSetup,
		};
	}

	return {
		...base,
		description: "Put the files back where they were backed up from on this server.",
		unavailableReason:
			serverOriginalLocationUnavailableReason === null ? null : (
				<>
					<span className="block">{serverOriginalLocationUnavailableReason}</span>
					<span className="block">{sourceMachine.reason}</span>
				</>
			),
	};
};

export const getRestoreDestinationOptions = (plan: RestorePlan): RestoreDestinationOption[] => {
	const { sourceMachine } = plan;
	const options = [getOriginalOption(plan)];

	if (sourceMachine.name) {
		options.push({
			id: "sourceFolder",
			title: `Another folder on ${sourceMachine.name}`,
			description: "Restore into a restore-enabled folder and leave the original files untouched.",
			unavailableReason:
				sourceMachine.status === "unavailable"
					? `Unavailable until ${sourceMachine.name} is reachable again.`
					: null,
			needsSourceSetup: false,
		});
	}

	options.push({
		id: "serverFolder",
		title: "A folder on this server",
		description: "Restore into a folder you choose on the machine running Zerobyte.",
		unavailableReason: null,
		needsSourceSetup: false,
	});

	return options;
};

const destinationIcons: Record<RestoreDestinationId, LucideIcon> = {
	original: Undo2,
	sourceFolder: FolderInput,
	serverFolder: Server,
};

type PickerProps = {
	options: RestoreDestinationOption[];
	value: RestoreDestinationId | null;
	onChange: (id: RestoreDestinationId) => void;
	details: Partial<Record<RestoreDestinationId, ReactNode>>;
};

export function RestoreDestinationPicker({ options, value, onChange, details }: PickerProps) {
	return (
		<RadioCardGroup aria-label="Restore destination" value={value} onValueChange={onChange}>
			{options.map((option) => {
				const Icon = destinationIcons[option.id];

				let panel: ReactNode = null;
				if (option.needsSourceSetup) {
					panel = <SourceSetupInstructions />;
				} else if (option.id === value) {
					panel = details[option.id];
				}

				return (
					<RadioCard
						key={option.id}
						value={option.id}
						title={option.title}
						description={option.description}
						unavailableReason={option.unavailableReason}
						icon={<Icon />}
					>
						{panel}
					</RadioCard>
				);
			})}
		</RadioCardGroup>
	);
}

function SourceSetupInstructions() {
	return (
		<div className="space-y-3 text-sm text-muted-foreground [&_code]:rounded-sm [&_code]:bg-muted [&_code]:px-1.5 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-xs [&_code]:text-foreground">
			<p className="text-xs font-medium uppercase tracking-wide text-foreground">Enable restores on the agent</p>
			<p>
				On a Linux agent, run <code>sudo zerobyte-agent folders allow-restore</code> and choose the folders
				Zerobyte may restore into.
			</p>
			<p>
				For Docker Compose, set <code>"allowRestore": true</code> on a root in <code>ZEROBYTE_AGENT_ROOTS</code>
				, make its mount writable, and recreate the agent container.
			</p>
			<p>Update the agent if it lacks this command. Reload this page after it reconnects.</p>
			<a
				className="inline-flex items-center gap-1.5 text-foreground underline underline-offset-4"
				href="https://zerobyte.app/docs/guides/remote-agents#restore-on-the-source-machine"
				target="_blank"
				rel="noreferrer"
			>
				Restore setup guide
				<ExternalLink className="size-3.5" />
			</a>
		</div>
	);
}
