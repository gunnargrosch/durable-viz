import {
  createRetryStrategy,
  DurableContext,
  withDurableExecution,
} from "@aws/durable-execution-sdk-js";

const pausing = createRetryStrategy({ maxAttempts: 6, pauseEvery: 2 });
const deciding = (error: Error, attempt: number) => ({ shouldRetry: attempt < 3, pause: true });
const plain = createRetryStrategy({ maxAttempts: 3 });

export const handler = withDurableExecution(
  async (_event: unknown, context: DurableContext) => {
    await context.step("inline-pause-every", async () => "a", {
      retryStrategy: createRetryStrategy({ maxAttempts: 6, pauseEvery: 2 }),
    });
    await context.step("variable-pause-every", async () => "b", { retryStrategy: pausing });
    await context.step("decision-pause", async () => "c", { retryStrategy: deciding });
    await context.step("hook", async () => "d", {
      onPause: async ({ durableExecutionArn }) => {
        console.log(durableExecutionArn);
      },
    });
    await context.waitForCallback("approval", async () => {}, {
      onPause: async () => {},
    });
    await context.step("plain", async () => "e", { retryStrategy: plain });
    await context.step("outer", async () => {
      return "f";
    });
    return "done";
  },
);
