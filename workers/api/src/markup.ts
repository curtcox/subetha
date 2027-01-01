// Text placed in HTML or XML is escaped by escapeHtml from @subetha/sdk/chat, which the Markdown
// renderer also uses; XML outputs (feeds, TwiML) also drop the characters XML 1.0 forbids.
import { escapeHtml } from "@subetha/sdk/protocol";

export const escapeXml = (s: string) => escapeHtml(s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "");
