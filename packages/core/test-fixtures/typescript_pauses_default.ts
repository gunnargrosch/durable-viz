import { createRetryStrategy, DurableContext, withDurableExecution } from "@aws/durable-execution-sdk-js";

export const handler = withDurableExecution(
  async (_event: unknown, context: DurableContext) => {
    await context.step("inherits", async () => "a");
    await context.step("own", async () => "b", {
      retryStrategy: createRetryStrategy({ maxAttempts: 2 }),
    });
    return "done";
  },
  { defaultRetryStrategy: createRetryStrategy({ maxAttempts: 5, pauseEvery: 1 }) },
);
