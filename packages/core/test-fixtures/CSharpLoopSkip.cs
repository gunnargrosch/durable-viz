using Amazon.Lambda.Core;
using Amazon.Lambda.DurableExecution;

namespace Records;

public class Function
{
    public Task<DurableExecutionInvocationOutput> Handler(
        DurableExecutionInvocationInput input, ILambdaContext context)
        => DurableFunction.WrapAsync<RecordBatch, BatchResult>(Workflow, input, context);

    private async Task<BatchResult> Workflow(RecordBatch batch, IDurableContext ctx)
    {
        foreach (var record in batch.Records)
        {
            var validation = await ctx.StepAsync(async (_, _) => Check(record), name: "validate");

            if (validation.Skip)
            {
                continue;
            }

            await ctx.StepAsync(async (_, _) => await EnrichAsync(record), name: "enrich");
            await ctx.StepAsync(async (_, _) => await NotifyAsync(record), name: "notify");
        }

        for (var i = 0; i < batch.Pages; i++)
        {
            var page = await ctx.StepAsync(async (_, _) => await FetchAsync(i), name: "fetch-page");
            if (page.IsLast) break;
            await ctx.StepAsync(async (_, _) => await StoreAsync(page), name: "store-page");
        }

        return new BatchResult("done");
    }
}
