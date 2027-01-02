import type { NotificationConfig } from "~/schemas/notifications";

export const buildTelegramShoutrrrUrl = (config: Extract<NotificationConfig, { type: "telegram" }>) => {
	const token = encodeURIComponent(config.botToken).replace("%3A", ":");
	const chat = encodeURIComponent(config.chatId);
	const thread = config.threadId ? `:${encodeURIComponent(config.threadId)}` : "";

	return `telegram://${token}@telegram?channels=${chat}${thread}`;
};
