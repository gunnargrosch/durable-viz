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
            if (record.Deleted)
            {
                await ctx.StepAsync(async (_, _) => await ArchiveAsync(record), name: "archive");
                continue;
            }

            foreach (var part in record.Parts)
            {
                if (part.Empty) continue;
                await ctx.StepAsync(async (_, _) => await UploadAsync(part), name: "upload-part");
            }

            await ctx.StepAsync(async (_, _) => await IndexAsync(record), name: "index");
        }

        await ctx.StepAsync(async (_, _) => await FinishAsync(batch), name: "finish");
        return new BatchResult("done");
    }
}
