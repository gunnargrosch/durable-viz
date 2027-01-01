import { createRetryStrategy, DurableContext, withDurableExecution } from "@aws/durable-execution-sdk-js";

export const handler = withDurableExecution(async (_event: unknown, context: DurableContext) => {
  await context.step("zero", async () => 1, { retryStrategy: createRetryStrategy({ maxAttempts: 5, pauseEvery: 0 }) });
  await context.step("undefined", async () => 1, { retryStrategy: createRetryStrategy({ maxAttempts: 5, pauseEvery: undefined }) });
  await context.step("three", async () => 1, { retryStrategy: createRetryStrategy({ maxAttempts: 5, pauseEvery: 3 }) });
  await context.step("variable", async () => 1, { retryStrategy: createRetryStrategy({ maxAttempts: 5, pauseEvery: everyN }) });
  await context.step("decision-false", async () => 1, { retryStrategy: () => ({ shouldRetry: true, pause: false }) });
  await context.step("decision-true", async () => 1, { retryStrategy: () => ({ shouldRetry: true, pause: true }) });
  return "done";
});

const everyN = Number(process.env.PAUSE_EVERY);
