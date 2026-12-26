import { Link } from "@tanstack/react-router";
import { toControllerOrigin } from "@zerobyte/contracts/agent-connection";
import { ArrowRight, Check, Copy, TriangleAlert } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { CreateRemoteAgentResponse } from "~/client/api-client/types.gen";
import { Alert, AlertDescription, AlertTitle } from "~/client/components/ui/alert";
import { Checkbox } from "~/client/components/ui/checkbox";
import { Button } from "~/client/components/ui/button";
import { Input } from "~/client/components/ui/input";
import { Label } from "~/client/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "~/client/components/ui/tabs";
import { cn } from "~/client/lib/utils";
import {
	getMachineDisplayName,
	isValidMachineName,
	MACHINE_NAME_MAX_LENGTH,
	normalizeMachineName,
} from "~/lib/machine-name";
import { createConnectionCommand } from "./connection-command";
import { createDockerCompose } from "./connection-docker";
import { RepositoryChoices, useEditableRepositories } from "./machine-repository-access";
import { machinesLink } from "./machine-links";

const installationGuide = "https://zerobyte.app/docs/guides/remote-agents";

function SetupGuideLink({ children }: { children: ReactNode }) {
	return (
		<a href={installationGuide} target="_blank" rel="noreferrer" className="underline underline-offset-4">
			{children}
		</a>
	);
}

/** Mirrors `CodeBlock`, but stays a textarea so a blocked clipboard can fall back to a selected field. */
export function CopyField({
	value,
	label,
	filename,
	wrap = "soft",
}: {
	value: string;
	/** Accessible name of the field; also used in the copy feedback. */
	label: string;
	filename: string;
	wrap?: "soft" | "off";
}) {
	const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "failed">("idle");

	const fieldRef = useRef<HTMLTextAreaElement>(null);

	useEffect(() => {
		if (copyStatus !== "copied") return;

		const timeout = window.setTimeout(() => setCopyStatus("idle"), 3_000);
		return () => window.clearTimeout(timeout);
	}, [copyStatus]);

	const copy = async () => {
		try {
			await navigator.clipboard.writeText(value);
			setCopyStatus("copied");
		} catch {
			setCopyStatus("failed");
			fieldRef.current?.focus();
			fieldRef.current?.select();
		}
	};

	const copied = copyStatus === "copied";

	return (
		<div className="min-w-0 space-y-2">
			<div className="min-w-0 overflow-hidden rounded-sm bg-card-header ring-1 ring-border">
				<div className="flex h-9 items-center justify-between gap-2 border-b border-border pr-1 pl-4 text-xs">
					<div className="flex min-w-0 items-center gap-1.5">
						<span className="h-2.5 w-2.5 shrink-0 rounded-full bg-rose-500" />
						<span className="h-2.5 w-2.5 shrink-0 rounded-full bg-amber-500" />
						<span className="h-2.5 w-2.5 shrink-0 rounded-full bg-emerald-500" />
						<span className="ml-3 truncate font-medium">{filename}</span>
					</div>
					<Button
						type="button"
						variant="ghost"
						size="sm"
						className="h-7 shrink-0"
						aria-label={`${copied ? "Copied" : "Copy"} ${label.toLowerCase()}`}
						onClick={copy}
					>
						{copied ? (
							<Check className="mr-1.5 size-3.5 text-success" aria-hidden="true" />
						) : (
							<Copy className="mr-1.5 size-3.5" aria-hidden="true" />
						)}
						{copied ? "Copied" : "Copy"}
					</Button>
				</div>
				<textarea
					ref={fieldRef}
					aria-label={label}
					readOnly
					value={value}
					wrap={wrap}
					spellCheck={false}
					className="block max-h-[28rem] min-h-0 w-full resize-none overflow-auto bg-transparent px-4 py-3 font-mono text-xs leading-relaxed text-foreground/80 outline-none field-sizing-content"
					onFocus={(event) => event.currentTarget.select()}
					onClick={(event) => event.currentTarget.select()}
				/>
			</div>
			<p
				aria-live="polite"
				aria-atomic="true"
				className={cn("text-xs", copyStatus === "failed" ? "text-destructive" : "sr-only")}
			>
				{copied && `${label} copied.`}
				{copyStatus === "failed" && "Could not copy. The text is selected; copy it with Ctrl+C or Command+C."}
			</p>
		</div>
	);
}

function InstructionStep({ index, title, children }: { index: number; title: ReactNode; children: ReactNode }) {
	return (
		<li className="relative flex min-w-0 gap-4 pb-6 last:pb-0">
			<span
				className="absolute top-6 bottom-0 left-3 w-px -translate-x-1/2 bg-border [li:last-child>&]:hidden"
				aria-hidden="true"
			/>
			<span
				className="flex size-6 shrink-0 items-center justify-center rounded-full border text-xs font-medium"
				aria-hidden="true"
			>
				{index}
			</span>
			<div className="min-w-0 flex-1 space-y-3">
				<p className="text-sm leading-6 font-medium">{title}</p>
				{children}
			</div>
		</li>
	);
}

function Troubleshooting({ command }: { command: string }) {
	return (
		<p className="text-xs text-pretty text-muted-foreground">
			Not connecting? Check the agent with <code className="text-foreground">{command}</code> or read the{" "}
			<SetupGuideLink>setup guide</SetupGuideLink>.
		</p>
	);
}

export function DeploymentInstructions({
	credential,
	reconnecting = false,
}: {
	credential: CreateRemoteAgentResponse;
	reconnecting?: boolean;
}) {
	const insecure = toControllerOrigin(credential.controllerUrl).startsWith("http:");
	const machineName = getMachineDisplayName(credential.agent.name);
	const [allowRestore, setAllowRestore] = useState(false);
	const allowRestoreId = useId();

	return (
		<div className="min-w-0 space-y-6">
			{insecure && (
				<Alert variant="warning">
					<TriangleAlert className="size-4" aria-hidden="true" />
					<AlertTitle>Connection isn’t secure</AlertTitle>
					<AlertDescription>
						Credentials and controller traffic will be sent unencrypted. Use HTTPS, or explicitly set
						ZEROBYTE_AGENT_ALLOW_INSECURE_HTTP=true on the controller to allow HTTP connections.
					</AlertDescription>
				</Alert>
			)}

			<Tabs defaultValue="linux" className="min-w-0 gap-6">
				<TabsList aria-label="Deployment method" className="justify-start">
					<TabsTrigger value="linux">Linux installer</TabsTrigger>
					<TabsTrigger value="docker">Docker</TabsTrigger>
				</TabsList>

				<TabsContent value="linux" className="min-w-0 space-y-6">
					<ol className="min-w-0">
						<InstructionStep index={1} title={`Run this command on ${machineName}`}>
							<CopyField
								label="Connection command"
								filename="Terminal"
								value={createConnectionCommand(credential.controllerUrl)}
							/>
						</InstructionStep>
						<InstructionStep index={2} title="Paste the connection code when prompted">
							<CopyField label="Connection code" filename="Connection code" value={credential.token} />
						</InstructionStep>
					</ol>
					<Troubleshooting command="sudo zerobyte-agent logs --follow" />
				</TabsContent>

				<TabsContent value="docker" className="min-w-0 space-y-6">
					<ol className="min-w-0">
						<InstructionStep
							index={1}
							title={
								reconnecting
									? "Replace the connection code in your existing compose.yaml"
									: `Save this as compose.yaml on ${machineName}`
							}
						>
							{!reconnecting && (
								<label htmlFor={allowRestoreId} className="flex items-start gap-2 text-sm">
									<Checkbox
										id={allowRestoreId}
										checked={allowRestore}
										onCheckedChange={(checked) => setAllowRestore(checked === true)}
									/>
									<span>
										Allow restores into this folder
										<span className="block text-muted-foreground">
											The container can write to this mount when enabled.
										</span>
									</span>
								</label>
							)}
							<CopyField
								label="Docker Compose configuration"
								filename="compose.yaml"
								wrap="off"
								value={createDockerCompose(
									credential.controllerUrl,
									credential.token,
									machineName,
									!reconnecting && allowRestore,
								).trimEnd()}
							/>
							{!reconnecting && (
								<p className="text-sm text-pretty text-muted-foreground">
									Replace <code className="text-foreground">/path/on/host</code> with the folder you
									want to back up.
								</p>
							)}
						</InstructionStep>
						<InstructionStep index={2} title="Start the agent">
							<CopyField
								label="Start command"
								filename="Terminal"
								value={reconnecting ? "docker compose up -d --force-recreate" : "docker compose up -d"}
							/>
						</InstructionStep>
					</ol>
					<Troubleshooting command="docker compose logs -f agent" />
				</TabsContent>
			</Tabs>
		</div>
	);
}

const requirements = [
	"Linux (x64 or ARM64) with systemd and Restic 0.18 or newer, or any host with Docker",
	"Network access to this Zerobyte server and to your backup repository",
];

export function CreateMachineForm({
	pending,
	failed,
	onCreate,
}: {
	pending: boolean;
	failed: boolean;
	onCreate: (name: string, repositoryIds: string[]) => void;
}) {
	const [machineName, setMachineName] = useState("");
	const repositories = useEditableRepositories();
	const [selection, setSelection] = useState<string[]>();
	const availableIds = repositories.data?.map((repo) => repo.id) ?? [];
	const selected = selection ? selection.filter((id) => availableIds.includes(id)) : availableIds;

	const isValid = isValidMachineName(machineName);
	const hasError = machineName.length > 0 && !isValid;

	return (
		<form
			className="space-y-6"
			onSubmit={(event) => {
				event.preventDefault();
				if (isValid && !pending && repositories.data) onCreate(normalizeMachineName(machineName), selected);
			}}
		>
			<div className="space-y-2">
				<Label htmlFor="remote-machine-name">Machine name</Label>
				<Input
					id="remote-machine-name"
					value={machineName}
					placeholder="e.g. Archive server"
					disabled={pending}
					onChange={(event) => setMachineName(event.target.value)}
					maxLength={MACHINE_NAME_MAX_LENGTH}
					aria-invalid={hasError}
					aria-describedby={
						hasError ? "remote-machine-name-hint remote-machine-name-error" : "remote-machine-name-hint"
					}
					required
				/>
				<p id="remote-machine-name-hint" className="text-pretty text-xs text-muted-foreground">
					Choose a name you’ll recognize when creating sources.
				</p>
				{hasError && (
					<p id="remote-machine-name-error" role="alert" className="text-pretty text-sm text-destructive">
						Enter a non-empty machine name without invisible control or formatting characters.
					</p>
				)}
			</div>

			{repositories.data && (
				<RepositoryChoices
					repositories={repositories.data}
					selected={selected}
					onChange={setSelection}
					disabled={pending}
				/>
			)}
			{repositories.isError && (
				<p role="alert" className="text-sm text-destructive">
					Could not load repository access.{" "}
					<Button type="button" variant="link" onClick={() => void repositories.refetch()}>
						Retry
					</Button>
				</p>
			)}
			<div className="space-y-2">
				<p className="text-sm font-medium">The machine needs</p>
				<ul className="list-disc space-y-1 pl-5 text-sm text-pretty text-muted-foreground marker:text-muted-foreground/50">
					{requirements.map((requirement) => (
						<li key={requirement}>{requirement}</li>
					))}
				</ul>
				<p className="text-xs text-muted-foreground">
					More in the <SetupGuideLink>setup guide</SetupGuideLink>.
				</p>
			</div>

			{failed && (
				<p role="alert" className="text-sm text-destructive">
					Could not get the connection command. Check the name and try again.
				</p>
			)}

			<div className="flex justify-end gap-2 border-t pt-4">
				<Button asChild variant="secondary">
					<Link {...machinesLink}>Cancel</Link>
				</Button>
				<Button
					type="submit"
					variant="primary"
					loading={pending || repositories.isPending}
					disabled={!isValid || !repositories.data}
				>
					Continue
					<ArrowRight className="ml-2 size-4" aria-hidden="true" />
				</Button>
			</div>
		</form>
	);
}
