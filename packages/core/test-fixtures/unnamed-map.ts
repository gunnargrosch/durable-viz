import { withDurableExecution, DurableContext } from '@aws/durable-execution-sdk-js';

export const handler = withDurableExecution(async (event: any, context: DurableContext) => {
  const workItems = event.items;

  await context.step('prepare', async () => workItems.length);

  const mapResults = await context.map(workItems, async (ctx, item, index) => {
    return await ctx.step(`process-${index}`, async () => item);
  });

  await context.step('summarize', async () => mapResults.getResults());
});
