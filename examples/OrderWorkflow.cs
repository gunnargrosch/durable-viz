/**
 * Example durable function: order processing workflow.
 *
 * Run: npx durable-viz examples/OrderWorkflow.cs --open
 */

using Amazon.Lambda.Core;
using Amazon.Lambda.DurableExecution;
using Amazon.Lambda.Serialization.SystemTextJson;

[assembly: LambdaSerializer(typeof(DefaultLambdaJsonSerializer))]

namespace OrderWorkflow;

public class Function
{
    public Task<DurableExecutionInvocationOutput> Handler(
        DurableExecutionInvocationInput input, ILambdaContext context)
        => DurableFunction.WrapAsync<OrderEvent, OrderResult>(Workflow, input, context);

    private async Task<OrderResult> Workflow(OrderEvent order, IDurableContext ctx)
    {
        // Validate and enrich the order
        var validated = await ctx.StepAsync(
            async (_, _) => await Validate(order),
            name: "validate-order");

        // Check inventory and reserve payment in parallel
        var results = await ctx.ParallelAsync(
            new[]
            {
                new DurableBranch<object>("check-inventory", async (branchCtx, _) =>
                    await branchCtx.InvokeAsync<object, object>(
                        "InventoryFunction", new { items = validated.Items }, name: "check-inventory")),
                new DurableBranch<object>("reserve-payment", async (branchCtx, _) =>
                    await branchCtx.InvokeAsync<object, object>(
                        "PaymentFunction", new { total = validated.Total }, name: "reserve-payment")),
            },
            name: "prepare-order");

        // Synthesize preparation results
        var preparation = await ctx.StepAsync(
            async (_, _) => await ReviewResults(results.SuccessCount),
            name: "review-results");

        // High-value orders need manager approval
        if (order.Total > 5000)
        {
            var approval = await ctx.WaitForCallbackAsync<ApprovalResult>(
                async (callbackId, _, _) => await NotifyManager(callbackId, order),
                name: "manager-approval",
                config: new WaitForCallbackConfig { Timeout = TimeSpan.FromHours(24) });

            if (!approval.Approved)
            {
                return new OrderResult { Status = "rejected", OrderId = order.OrderId, Notes = approval.Notes };
            }
        }

        // Fulfill the order
        var shipment = await ctx.StepAsync(
            async (_, _) => await FulfillOrder(order),
            name: "fulfill-order");

        return new OrderResult { Status = "completed", OrderId = order.OrderId, Shipment = shipment };
    }

    private static Task<OrderEvent> Validate(OrderEvent order) => Task.FromResult(order);

    private static Task<Preparation> ReviewResults(int succeeded) => Task.FromResult(new Preparation { Ready = true, Succeeded = succeeded });

    private static Task<Shipment> FulfillOrder(OrderEvent order) => Task.FromResult(new Shipment { Shipped = true, TrackingId = $"TRK-{order.OrderId}" });

    private static Task NotifyManager(string callbackId, OrderEvent order)
    {
        Console.WriteLine($"Awaiting approval for {order.OrderId}: {callbackId}");
        return Task.CompletedTask;
    }
}

public class OrderEvent
{
    public string OrderId { get; set; } = "";
    public string[] Items { get; set; } = [];
    public decimal Total { get; set; }
}

public class Preparation
{
    public bool Ready { get; set; }
    public int Succeeded { get; set; }
}

public class Shipment
{
    public bool Shipped { get; set; }
    public string? TrackingId { get; set; }
}

public class ApprovalResult
{
    public bool Approved { get; set; }
    public string? Notes { get; set; }
}

public class OrderResult
{
    public string? Status { get; set; }
    public string? OrderId { get; set; }
    public string? Notes { get; set; }
    public Shipment? Shipment { get; set; }
}
