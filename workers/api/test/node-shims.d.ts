// test/chat-cli.test.ts runs the SDK's CLI, whose Node-only LAN module the Worker never loads.
declare module "node:dgram";
