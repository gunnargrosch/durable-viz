import {
  createRetryStrategy,
  DurableContext,
  StepSemantics,
  withDurableExecution,
} from "@aws/durable-execution-sdk-js";

const sharedConfig = { semantics: StepSemantics.AtLeastOnce };

export const handler = withDurableExecution(
  async (_event: unknown, context: DurableContext) => {
    await context.step("inherits", async () => "a");
    await context.step("inline-retry", async () => "b", {
      retryStrategy: (error: Error, attempt: number) => ({ shouldRetry: attempt < 2 }),
    });
    await context.step("config-variable", async () => "c", sharedConfig);
    await context.step("config-spread", async () => "d", { ...sharedConfig });
    return "done";
  },
  {
    defaultStepSemantics: StepSemantics.AtMostOncePerRetry,
    defaultRetryStrategy: createRetryStrategy({ maxAttempts: 4 }),
  },
);
