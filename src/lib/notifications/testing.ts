import type { MailTransport } from "../mail/config";

export function mailbox() {
	const messages: Extract<Parameters<MailTransport["sendMail"]>[0], { text: string }>[] = [];
	const transport: MailTransport = {
		async sendMail(message) {
			if (!("text" in message)) throw new Error("Expected plain text");
			messages.push(message);
			return {};
		},
	};
	return { messages, transport };
}

export function actionToken(text: string, action: "confirm" | "unsubscribe") {
	const match = text.match(new RegExp(`#${action}=([\\w-]{43})`));
	if (!match) throw new Error(`Missing ${action} link`);
	return match[1]!;
}
