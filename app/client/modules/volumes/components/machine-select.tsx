import { BUILT_IN_LOCAL_AGENT_ID } from "@zerobyte/contracts/backup-context";
import type { SourceMachine } from "@zerobyte/contracts/volumes";
import { FormControl } from "~/client/components/ui/form";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "~/client/components/ui/select";
import { getMachineStatus, isMachineAvailable, machineStatusLabels } from "~/client/lib/machine-status";

type Props = {
	machines: SourceMachine[];
	value: string;
	onValueChange: (value: string) => void;
	includeServer?: boolean;
};

export const MachineSelect = ({ machines, value, onValueChange, includeServer }: Props) => (
	<Select value={value} onValueChange={onValueChange}>
		<FormControl>
			<SelectTrigger className="w-full">
				<SelectValue placeholder="Choose a machine" />
			</SelectTrigger>
		</FormControl>
		<SelectContent>
			{includeServer && <SelectItem value={BUILT_IN_LOCAL_AGENT_ID}>This server</SelectItem>}
			{machines.map((machine) => (
				<SelectItem key={machine.id} value={machine.id} disabled={!isMachineAvailable(machine)}>
					{machine.name} · {machineStatusLabels[getMachineStatus(machine)]}
				</SelectItem>
			))}
		</SelectContent>
	</Select>
);
