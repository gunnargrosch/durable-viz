import * as sdk from "@aws/durable-execution-sdk-js";

export const handler = sdk.withDurableExecution(
  async (_event: unknown, context: sdk.DurableContext) => {
    await context.step("namespaced", async () => "a");
    return "done";
  },
);
