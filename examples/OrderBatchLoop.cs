/**
 * Example durable function: batch order processing with loops.
 *
 * Run: npx durable-viz examples/OrderBatchLoop.cs --open
 */

using Amazon.Lambda.Core;
using Amazon.Lambda.DurableExecution;
using Amazon.Lambda.Serialization.SystemTextJson;

[assembly: LambdaSerializer(typeof(DefaultLambdaJsonSerializer))]

namespace OrderBatch;

public class Function
{
    public Task<DurableExecutionInvocationOutput> Handler(
        DurableExecutionInvocationInput input, ILambdaContext context)
        => DurableFunction.WrapAsync<Batch, BatchResult>(Workflow, input, context);

    private async Task<BatchResult> Workflow(Batch batch, IDurableContext ctx)
    {
        await ctx.StepAsync(async (_, _) => await LoadBatch(batch), name: "load-batch");

        // Runs once per order. Each iteration is a separate set of checkpointed steps.
        foreach (var order in batch.Orders)
        {
            await ctx.StepAsync(async (_, _) => await Validate(order), name: "validate-order");

            if (order.Total > 10000)
            {
                await ctx.WaitForCallbackAsync<object>(
                    async (callbackId, _, _) => await NotifyManager(callbackId, order),
                    name: "manager-approval");
            }

            await ctx.StepAsync(async (_, _) => await Charge(order), name: "charge-order");
        }

        // Poll up to three times, waiting between attempts.
        for (int attempt = 0; attempt < 3; attempt++)
        {
            await ctx.WaitAsync(TimeSpan.FromSeconds(30), name: "wait-for-settlement");
            await ctx.StepAsync(async (_, _) => await CheckSettlement(batch), name: "check-settlement");
        }

        return await ctx.StepAsync(async (_, _) => await SendSummary(batch), name: "send-summary");
    }

    private static Task<int> LoadBatch(Batch batch) => Task.FromResult(batch.Orders.Length);

    private static Task<bool> Validate(Order order) => Task.FromResult(!string.IsNullOrEmpty(order.Id));

    private static Task<bool> Charge(Order order) => Task.FromResult(order.Total > 0);

    private static Task<bool> CheckSettlement(Batch batch) => Task.FromResult(false);

    private static Task<BatchResult> SendSummary(Batch batch) => Task.FromResult(new BatchResult { Status = "completed" });

    private static Task NotifyManager(string callbackId, Order order)
    {
        Console.WriteLine($"Approval needed for {order.Id}: {callbackId}");
        return Task.CompletedTask;
    }
}

public class Batch
{
    public Order[] Orders { get; set; } = [];
}

public class Order
{
    public string Id { get; set; } = "";
    public decimal Total { get; set; }
}

public class BatchResult
{
    public string? Status { get; set; }
}
