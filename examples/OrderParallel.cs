/**
 * Example durable function: a short workflow that fans out into parallel checks.
 *
 * Run: npx durable-viz examples/OrderParallel.cs --open
 */

using Amazon.Lambda.Core;
using Amazon.Lambda.DurableExecution;
using Amazon.Lambda.Serialization.SystemTextJson;

[assembly: LambdaSerializer(typeof(DefaultLambdaJsonSerializer))]

namespace OrderParallel;

public class Function
{
    public Task<DurableExecutionInvocationOutput> Handler(
        DurableExecutionInvocationInput input, ILambdaContext context)
        => DurableFunction.WrapAsync<OrderEvent, OrderResult>(Workflow, input, context);

    private async Task<OrderResult> Workflow(OrderEvent order, IDurableContext ctx)
    {
        var validated = await ctx.StepAsync(
            async (_, _) => await Validate(order),
            name: "validate-order");

        var checks = await ctx.ParallelAsync(
            new[]
            {
                new DurableBranch<object>("check-inventory", async (branchCtx, _) =>
                    await branchCtx.InvokeAsync<object, object>(
                        "InventoryFunction", new { items = validated.Items }, name: "check-inventory")),
                new DurableBranch<object>("reserve-payment", async (branchCtx, _) =>
                    await branchCtx.InvokeAsync<object, object>(
                        "PaymentFunction", new { total = validated.Total }, name: "reserve-payment")),
                new DurableBranch<object>("screen-fraud", async (branchCtx, _) =>
                    await branchCtx.InvokeAsync<object, object>(
                        "FraudFunction", new { orderId = validated.OrderId }, name: "screen-fraud")),
                new DurableBranch<object>("quote-shipping", async (branchCtx, _) =>
                    await branchCtx.InvokeAsync<object, object>(
                        "ShippingFunction", new { items = validated.Items }, name: "quote-shipping")),
            },
            name: "run-checks");

        var confirmation = await ctx.StepAsync(
            async (_, _) => await ConfirmOrder(checks.SuccessCount),
            name: "confirm-order");

        return new OrderResult { Status = "completed", OrderId = order.OrderId, Confirmation = confirmation };
    }

    private static Task<OrderEvent> Validate(OrderEvent order) => Task.FromResult(order);

    private static Task<Confirmation> ConfirmOrder(int succeeded) => Task.FromResult(new Confirmation { Confirmed = true, Succeeded = succeeded });
}

public class OrderEvent
{
    public string OrderId { get; set; } = "";
    public string[] Items { get; set; } = [];
    public decimal Total { get; set; }
}

public class Confirmation
{
    public bool Confirmed { get; set; }
    public int Succeeded { get; set; }
}

public class OrderResult
{
    public string? Status { get; set; }
    public string? OrderId { get; set; }
    public Confirmation? Confirmation { get; set; }
}
