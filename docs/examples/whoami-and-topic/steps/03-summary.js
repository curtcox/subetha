// why: The topic is named under your handle; publishing to it (POST / with {"topic": ...}) is priced and charged per message.
export async function run(ctx) {
  ctx.show('table', [{ handle: ctx.state.whoami.handle, topic: ctx.state.topic.name, daily_cap_micros: ctx.state.topic.policy?.daily_cap_micros ?? null }]);
}
