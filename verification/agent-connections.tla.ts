type Socket = "first" | "second";
type Phase = "absent" | "waiting" | "connecting" | "persisting" | "ready" | "closing" | "retired";

let current: Socket | "none" = "none";
let phase: Record<Socket, Phase> = { first: "absent", second: "absent" };
let pending: Socket | "none" = "none";
let outbound: Socket | "none" = "none";
let firstSent = false;
let fenced = false;
let invalidDispatch = false;
let staleReply = false;
let lostRun = false;
let rejected: Record<Socket, boolean> = { first: false, second: false };

export const open = () => {
	if (phase.second !== "absent") return;
	if (phase.first === "absent") {
		current = "first";
		phase.first = "connecting";
		return;
	}
	current = "second";
	phase.second = "waiting";
	if (phase.first !== "retired") phase.first = "closing";
};

export const startReplacement = () => {
	if (phase.second !== "waiting" || phase.first !== "retired") return;
	phase.second = "connecting";
};

export const handshake = (socket: Socket, compatible: boolean) => {
	if (current !== socket || phase[socket] !== "connecting") return;
	rejected[socket] = !compatible;
	phase[socket] = compatible ? "persisting" : "closing";
};

export const onlineSaved = (socket: Socket, credentialValid: boolean) => {
	if (phase[socket] !== "persisting") return;
	rejected[socket] = !credentialValid;
	phase[socket] = credentialValid ? "ready" : "closing";
};

export const setFence = (blocked: boolean) => {
	fenced = blocked;
};

export const admit = () => {
	if (current === "none" || phase[current] !== "ready" || fenced || pending !== "none" || outbound !== "none") return;
	outbound = current;
	invalidDispatch = fenced || rejected[current];
};

export const send = () => {
	if (outbound === "none" || phase[outbound] !== "ready") return;
	pending = outbound;
	if (outbound === "first") firstSent = true;
	outbound = "none";
};

export const reply = (socket: Socket) => {
	if (socket === "first" ? !firstSent : phase.second !== "ready") return;
	if (socket !== current || pending === "none") return;
	staleReply = socket !== pending;
	pending = "none";
};

export const close = (socket: Socket) => {
	if (current === socket) phase[socket] = "closing";
};

export const finishRetirement = (socket: Socket) => {
	if (phase[socket] !== "closing") return;
	if (socket === "second" && phase.first !== "retired") return;
	lostRun = pending !== "none" && pending !== socket;
	pending = "none";
	outbound = "none";
	phase[socket] = "retired";
	if (current === socket) current = "none";
};

export const latestRegistered = () => phase.second === "absent" || phase.second === "retired" || current === "second";
export const retirementBeforeReuse = () => phase.second !== "ready" || phase.first === "retired";
export const authorizedAtAdmission = () => !invalidDispatch;
export const staleSocketsAreHarmless = () => !lostRun && !staleReply;
