import { DurableContext, withDurableExecution } from "@aws/durable-execution-sdk-js";

export const handler = withDurableExecution(
  async (_event: unknown, context: DurableContext) => {
    await context.step("first", async () => "a");
    return "done";
  },
  { defaultStepSemantics: "AtLeastOnceAsync" },
);
