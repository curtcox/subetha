// The chat bridge's desktop extension manifest (scripts/build-mcpb.mjs, MCP_PLAN.md phase 7).
import { describe, expect, it } from "vitest";
// @ts-expect-error: a build script, not typed
import { bridgeManifest } from "../scripts/build-mcpb.mjs";
import { CHAT_BRIDGE_TOOLS } from "../src/chat/bridge.ts";

describe("chat bridge .mcpb manifest", () => {
  it("runs the bundled CLI's stdio bridge with the state file the person picks", () => {
    const m = bridgeManifest("1.2.3");
    expect(m).toMatchObject({ manifest_version: "0.3", name: "subetha-chat-bridge", version: "1.2.3", author: { name: "SubEtha" }, icon: "icon.png", prompts_generated: true });
    expect(m.server).toEqual({ type: "node", entry_point: "server/cli.js", mcp_config: { command: "node", args: ["${__dirname}/server/cli.js", "chat", "bridge", "stdio"], env: { SUBETHA_BRIDGE_STATE: "${user_config.state_file}" } } });
    expect(m.user_config.state_file).toMatchObject({ type: "file", required: true });
    expect(m.tools.map((t: { name: string }) => t.name)).toEqual(CHAT_BRIDGE_TOOLS.map((t) => t.name));
  });
});
