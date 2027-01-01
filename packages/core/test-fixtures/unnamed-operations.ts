import { withDurableExecution, DurableContext } from '@aws/durable-execution-sdk-js';

export const handler = withDurableExecution(async (event: any, context: DurableContext) => {
  const workItems = event.items;
  const work = async () => 1;
  const check = async (state: number) => ({ shouldContinue: false });
  const branches = [async (ctx: DurableContext) => ctx.step('in-branch', work)];
  const delay = { seconds: 5 };
  const options = { timeout: { seconds: 60 } };

  await context.map(workItems, async (ctx, item) => ctx.step('per-item', async () => item));
  await context.map(workItems, async (ctx, item) => item, { maxConcurrency: 2 });
  await context.step(work);
  await context.step(work, { retryStrategy: undefined });
  await context.parallel(branches);
  await context.parallel(branches, { maxConcurrency: 1 });
  await context.waitForCallback(work);
  await context.waitForCallback(work, options);
  await context.waitForCondition(check, { initialState: 0 });
  await context.runInChildContext(work);
  await context.wait(delay);
  await context.createCallback(options);
  await context.invoke('billing-function', { id: 1 });

  const itemsName = 'named-items';
  await context.map(itemsName, workItems, async (ctx, item) => item);
  await context.step(itemsName, work);
  await context.parallel(itemsName, branches);
  await context.waitForCallback(itemsName, work);
  await context.waitForCondition(itemsName, check, { initialState: 0 });
  await context.runInChildContext(itemsName, work);
  await context.wait(itemsName, delay);
  await context.createCallback(itemsName);
  await context.invoke('named-invoke', 'billing-function', { id: 1 });
});
