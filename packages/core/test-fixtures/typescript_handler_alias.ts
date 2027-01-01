import { DurableContext, withDurableExecution as wde } from "@aws/durable-execution-sdk-js";

export const handler = wde(async (_event: unknown, context: DurableContext) => {
  await context.step("aliased", async () => "a");
  return "done";
});
