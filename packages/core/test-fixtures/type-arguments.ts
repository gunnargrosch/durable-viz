import { withDurableExecution, DurableContext } from '@aws/durable-execution-sdk-js';

export const handler = withDurableExecution(async (event: any, context: DurableContext) => {
  await context.waitForCallback<string>('top-callback', async (token: string) => {});
  const approval = await context.createCallback<boolean>('approval-callback');
  await context.waitForCondition<number>('poll-ready', async (state: number) => ({ shouldContinue: false }));
  await context.invoke<string, string>('call-billing', 'billing-function', 'x');
  await context.runInChildContext<string>('nested', async (child) => {
    await child.step<string>('inner-step', async () => 'a');
  });
  await context.parallel<string>('fan-out', [
    async (ctx) => {
      await ctx.waitForCallback<string>('branch-callback', async () => {});
      await ctx.wait({ seconds: 5 });
    },
  ]);
  await context.map<number, string>('each-item', ['a'], async (ctx, item) => {
    await ctx.step<string>('per-item', async () => item);
  });
});
