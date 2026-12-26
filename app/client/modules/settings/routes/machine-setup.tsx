import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ArrowRight, Check, CheckCircle2, ChevronRight, Loader2, TriangleAlert, XCircle } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
	createRemoteAgentMutation,
	listAgentsOptions,
	rotateRemoteAgentTokenMutation,
} from "~/client/api-client/@tanstack/react-query.gen";
import type { CreateRemoteAgentResponse, ListAgentsResponse } from "~/client/api-client/types.gen";
import { Alert, AlertAction, AlertContent, AlertDescription, AlertTitle } from "~/client/components/ui/alert";
import { Button } from "~/client/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "~/client/components/ui/card";
import { cn } from "~/client/lib/utils";
import { getMachineDisplayName } from "~/lib/machine-name";
import { MachineConnectionSuccess } from "../components/machine-connection-success";
import { machinesLink } from "../components/machine-links";
import { MachineNotice, type MachineNoticeTone } from "../components/machine-notice";
import { CreateMachineForm, DeploymentInstructions } from "../components/machine-setup-forms";
import { getMachinePresence } from "../components/machine-status-indicator";

type Agent = ListAgentsResponse[number];
type Enrollment = Pick<Agent, "id" | "credentialVersion" | "name"> & { issuedAt: number };
type ConnectionState = "waiting" | "connecting" | "degraded" | "stopped" | "expired" | "invalid";

const newMachineSteps = ["Name", "Install agent", "Connected"];
const reconnectSteps = ["Confirm", "Install agent", "Connected"];

const formatCountdown = (milliseconds: number) => {
	const seconds = Math.max(0, Math.ceil(milliseconds / 1_000));
	const minutes = Math.floor(seconds / 60);

	return `${minutes}:${String(seconds % 60).padStart(2, "0")}`;
};

function SetupSteps({ steps, current }: { steps: string[]; current: number }) {
	const lastIndex = steps.length - 1;

	return (
		<>
			<p className="text-sm text-muted-foreground sm:hidden" aria-hidden="true">
				Step {current + 1} of {steps.length} ·{" "}
				<span className="font-medium text-foreground">{steps[current]}</span>
			</p>
			<ol
				aria-label="Setup progress"
				className="flex items-center gap-2 text-sm text-muted-foreground max-sm:sr-only"
			>
				{steps.map((step, index) => {
					const active = index === current;
					// Reaching the last step means the whole flow is finished, not that it is in progress.
					const done = index < current || (active && index === lastIndex);

					return (
						<li
							key={step}
							aria-current={active ? "step" : undefined}
							className={cn("flex items-center gap-2", { "font-medium text-foreground": active })}
						>
							<span
								className={cn(
									"flex size-5 shrink-0 items-center justify-center rounded-full border text-[11px] font-medium tabular-nums",
									done && "border-success/40 bg-success/10 text-success",
									active && !done && "border-muted-foreground",
								)}
								aria-hidden="true"
							>
								{done ? <Check className="size-3" strokeWidth={3} /> : index + 1}
							</span>
							{step}
							{done && <span className="sr-only">(completed)</span>}
							{index < lastIndex && (
								<ChevronRight className="size-3.5 text-muted-foreground/60" aria-hidden="true" />
							)}
						</li>
					);
				})}
			</ol>
		</>
	);
}

const connectionStates: Record<
	ConnectionState,
	{ tone: MachineNoticeTone; title: (machineName: string) => string; description?: string }
> = {
	waiting: { tone: "info", title: (machineName) => `Waiting for ${machineName} to connect…` },
	connecting: { tone: "info", title: (machineName) => `${machineName} is connecting…` },
	degraded: {
		tone: "warning",
		title: () => "Couldn’t finish connecting",
		description: "Check the setup on your machine and try again.",
	},
	stopped: {
		tone: "warning",
		title: (machineName) => `${machineName} went offline`,
		description:
			"The code was accepted, but the agent isn’t connected. Make sure the software is running on your machine.",
	},
	expired: {
		tone: "error",
		title: () => "Connection code expired",
		description: "Get a fresh code to continue connecting this machine.",
	},
	invalid: {
		tone: "error",
		title: () => "Connection code no longer valid",
		description:
			"The machine was removed, revoked, or another connection code was issued. This code can no longer connect it.",
	},
};

const toneIcons: Record<MachineNoticeTone, ReactNode> = {
	info: <Loader2 className="animate-spin" />,
	warning: <TriangleAlert />,
	error: <XCircle />,
	success: <CheckCircle2 />,
};

function SetupFooter({ children }: { children: ReactNode }) {
	return <div className="flex justify-end gap-2 border-t pt-4">{children}</div>;
}

function BackToMachines() {
	return (
		<Button asChild variant="secondary">
			<Link {...machinesLink}>Back to machines</Link>
		</Button>
	);
}

function MachineUnavailable() {
	return (
		<>
			<Alert variant="destructive">
				<AlertTitle>Machine unavailable</AlertTitle>
				<AlertDescription>
					This machine no longer exists or belongs to another organization. Return to Settings to choose a
					machine.
				</AlertDescription>
			</Alert>
			<SetupFooter>
				<BackToMachines />
			</SetupFooter>
		</>
	);
}

export function MachineSetupPage({ agentId, organizationId }: { agentId?: string; organizationId: string }) {
	const [targetId, setTargetId] = useState(agentId);
	const [credential, setCredential] = useState<CreateRemoteAgentResponse | null>(null);
	const [enrollment, setEnrollment] = useState<Enrollment | null>(null);
	const [connected, setConnected] = useState<Agent | null>(null);
	const [now, setNow] = useState(Date.now);

	// Keep polling after success so folders shared with `zerobyte-agent folders add` show up live.
	let refetchInterval: number | false = false;
	if (targetId) refetchInterval = connected ? 5_000 : 2_000;

	const agentsQuery = useQuery({
		...listAgentsOptions({ query: { expectedOrganizationId: organizationId } }),
		refetchInterval,
		refetchIntervalInBackground: false,
	});

	const target = agentsQuery.data?.find((agent) => agent.id === targetId && agent.kind === "remote");
	let currentStep = 0;
	if (targetId) currentStep = 1;
	if (connected) currentStep = 2;

	const headingRef = useRef<HTMLHeadingElement>(null);

	const acceptCredential = (result: CreateRemoteAgentResponse) => {
		setTargetId(result.agent.id);
		setEnrollment({
			id: result.agent.id,
			credentialVersion: result.agent.credentialVersion,
			name: result.agent.name,
			issuedAt: Date.now(),
		});
		setCredential(result);
		setNow(Date.now());
	};

	const createAgent = useMutation({
		...createRemoteAgentMutation(),
		gcTime: 0,
		onSuccess: (result) => {
			acceptCredential(result);
			createAgent.reset();
		},
	});

	const rotateCredential = useMutation({
		...rotateRemoteAgentTokenMutation(),
		gcTime: 0,
		onSuccess: (result) => {
			acceptCredential(result);
			rotateCredential.reset();
		},
	});

	useEffect(() => {
		headingRef.current?.focus();
	}, [currentStep]);

	useEffect(() => {
		if (!credential) return;

		const interval = window.setInterval(() => setNow(Date.now()), 1_000);
		return () => window.clearInterval(interval);
	}, [credential]);

	if (
		enrollment &&
		target &&
		!agentsQuery.isError &&
		target.revokedAt === null &&
		target.credentialVersion === enrollment.credentialVersion + 1 &&
		target.status === "online"
	) {
		setConnected(target);
		setCredential(null);
		setEnrollment(null);
	}

	const replaceCode = () => {
		setCredential(null);
		setEnrollment(null);
		rotateCredential.reset();
	};

	const hasFreshStatus = agentsQuery.isSuccess;
	const consumed = !!enrollment && !!target && target.credentialVersion === enrollment.credentialVersion + 1;
	const expired = !!credential && now >= credential.expiresAt && !consumed;
	const replaced = !!enrollment && !!target && target.credentialVersion > enrollment.credentialVersion + 1;
	const unavailable =
		hasFreshStatus &&
		!!enrollment &&
		((!target && agentsQuery.dataUpdatedAt >= enrollment.issuedAt) || target?.revokedAt != null || replaced);
	const canDeploy = credential && !expired && !unavailable;
	const machineName = getMachineDisplayName(connected?.name ?? enrollment?.name ?? target?.name ?? "");
	// Keep the snapshot through failed refreshes, but not once a successful refresh no longer lists the machine.
	const removed = !!connected && hasFreshStatus && !target;
	const connectedAgent = connected && !removed ? (target ?? connected) : null;
	const finishingSetup = !!target && getMachinePresence(target) === "pending";

	let stepperIndex = 0;
	if (credential) stepperIndex = 1;
	if (connected) stepperIndex = 2;

	let connectionState: ConnectionState = "waiting";
	if (consumed && target?.status === "connecting") connectionState = "connecting";
	if (target?.status === "degraded") connectionState = "degraded";
	if (consumed && target?.status === "offline") connectionState = "stopped";
	if (unavailable) connectionState = "invalid";
	if (expired) connectionState = "expired";

	let title = "Connect Machine";
	if (currentStep === 1) {
		title = target ? `Reconnect ${machineName}` : "Reconnect machine";
		if (finishingSetup) title = `Finish setting up ${machineName}`;
	}
	if (credential) title = `Connect ${machineName}`;
	if (connected) title = removed ? `${machineName} was removed` : `${machineName} is connected`;

	const state = connectionStates[connectionState];

	let statusAction: ReactNode = null;
	if (credential && !expired && !unavailable) {
		statusAction = (
			<span role="timer" className="text-xs whitespace-nowrap text-muted-foreground">
				Code expires in{" "}
				<span className="text-foreground tabular-nums">{formatCountdown(credential.expiresAt - now)}</span>
			</span>
		);
	} else if (expired && target) {
		statusAction = (
			<Button
				variant="primary"
				size="sm"
				loading={rotateCredential.isPending}
				onClick={() => rotateCredential.mutate({ path: { agentId: target.id } })}
			>
				Get a new code
			</Button>
		);
	} else if (unavailable && target) {
		statusAction = (
			<Button variant="outline" size="sm" onClick={replaceCode}>
				Reconnect machine
			</Button>
		);
	}

	return (
		<div className="mx-auto w-full max-w-5xl space-y-6">
			<Card>
				<CardHeader className="gap-3">
					<CardTitle className="min-w-0">
						<h1
							ref={headingRef}
							tabIndex={-1}
							className="text-balance outline-none [overflow-wrap:anywhere]"
						>
							{title}
						</h1>
					</CardTitle>
					<SetupSteps steps={agentId ? reconnectSteps : newMachineSteps} current={stepperIndex} />
				</CardHeader>

				<CardContent className="min-w-0 space-y-6">
					{currentStep === 0 && (
						<CreateMachineForm
							pending={createAgent.isPending}
							failed={createAgent.isError}
							onCreate={(name, repositoryIds) => createAgent.mutate({ body: { name, repositoryIds } })}
						/>
					)}

					{currentStep === 1 && agentsQuery.isError && (
						<Alert variant="destructive">
							<AlertContent>
								<AlertTitle>Could not check the connection</AlertTitle>
								<AlertDescription>
									Check your connection to Zerobyte, then try again. Success will appear once the
									machine is ready.
								</AlertDescription>
							</AlertContent>
							<AlertAction>
								<Button
									variant="outline"
									size="sm"
									onClick={() => void agentsQuery.refetch()}
									loading={agentsQuery.isFetching}
								>
									Retry connection check
								</Button>
							</AlertAction>
						</Alert>
					)}

					{currentStep === 1 && !credential && (
						<>
							{agentsQuery.isPending && (
								<output className="block text-sm text-muted-foreground">Loading machine…</output>
							)}

							{hasFreshStatus && !target && <MachineUnavailable />}

							{target && (
								<>
									{finishingSetup ? (
										<Alert variant="info">
											<AlertTitle>{machineName} hasn’t connected yet</AlertTitle>
											<AlertDescription>
												Get a new connection code to finish setup. Any earlier code for this
												machine stops working.
											</AlertDescription>
										</Alert>
									) : (
										<Alert variant="warning">
											<AlertTitle>Reconnecting disconnects {machineName}</AlertTitle>
											<AlertDescription>
												This disconnects the machine until you finish setup. Reconnect between
												backup runs. Your folders and Sources will be kept.
											</AlertDescription>
										</Alert>
									)}
									{rotateCredential.isError && (
										<p role="alert" className="text-sm text-destructive">
											Could not get a new connection code. Try again.
										</p>
									)}
									<SetupFooter>
										<Button asChild variant="secondary">
											<Link {...machinesLink}>Cancel</Link>
										</Button>
										<Button
											variant="primary"
											disabled={!hasFreshStatus}
											loading={rotateCredential.isPending}
											onClick={() => rotateCredential.mutate({ path: { agentId: target.id } })}
										>
											Get new connection code
											<ArrowRight className="ml-2 size-4" aria-hidden="true" />
										</Button>
									</SetupFooter>
								</>
							)}
						</>
					)}

					{currentStep === 1 && credential && (
						<>
							<output className="block">
								<MachineNotice
									tone={state.tone}
									icon={toneIcons[state.tone]}
									title={state.title(machineName)}
									action={statusAction}
								>
									{state.description && <p>{state.description}</p>}
									{rotateCredential.isError && (
										<p className="text-destructive">
											Could not get a new connection code. Try again.
										</p>
									)}
								</MachineNotice>
							</output>
							{canDeploy && (
								<DeploymentInstructions
									key={credential.token}
									credential={credential}
									reconnecting={!!agentId && !finishingSetup}
								/>
							)}
							<SetupFooter>
								<BackToMachines />
							</SetupFooter>
						</>
					)}

					{connectedAgent && <MachineConnectionSuccess agent={connectedAgent} />}
					{removed && <MachineUnavailable />}
				</CardContent>
			</Card>
		</div>
	);
}
