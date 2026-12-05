-- Where a chat bridge runs (CHAT_BRIDGE_HOSTING_PLAN.md, spec/chat.md §5.2), signed into its pairing
-- proof (subetha-chat-bridge-v2): local (a stdio process on its operator's own device, no endpoint),
-- node (the Node server on a machine its operator controls), cloudflare (a Worker in its operator's
-- own Cloudflare account) or other. It tells the member, before approving, who besides the AI client
-- will see plaintext. NULL for bridges paired with the v1 proof, which didn't sign it.
ALTER TABLE chat_bridges ADD COLUMN hosting TEXT;
