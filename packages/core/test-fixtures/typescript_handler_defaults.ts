import {
  createRetryStrategy,
  DurableContext,
  StepSemantics,
  withDurableExecution,
} from "@aws/durable-execution-sdk-js";

const handlerConfig = {
  defaultStepSemantics: StepSemantics.AtMostOncePerRetry,
  defaultRetryStrategy: createRetryStrategy({ maxAttempts: 4 }),
};

export const handler = withDurableExecution(
  async (_event: unknown, context: DurableContext) => {
    await context.step("inherits", async () => "a");
    await context.step("own-semantics", async () => "b", {
      semantics: StepSemantics.AtLeastOnce,
    });
    await context.step("own-retry", async () => "c", { retryStrategy: fastRetry });
    await context.parallel("fan-out", [
      async (ctx: DurableContext) => ctx.step("in-branch", async () => "d"),
    ]);
    return "done";
  },
  handlerConfig,
);

const fastRetry = createRetryStrategy({ maxAttempts: 2 });
