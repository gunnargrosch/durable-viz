/**
 * Example durable function: order processing with the config options of each operation.
 *
 * Run: npx durable-viz examples/OrderWorkflowConfig.cs --open
 */

using Amazon.Lambda.Core;
using Amazon.Lambda.DurableExecution;
using Amazon.Lambda.Serialization.SystemTextJson;

[assembly: LambdaSerializer(typeof(DefaultLambdaJsonSerializer))]

namespace OrderWorkflowConfig;

public class Function
{
    public Task<DurableExecutionInvocationOutput> Handler(
        DurableExecutionInvocationInput input, ILambdaContext context)
        => DurableFunction.WrapAsync<OrderEvent, OrderResult>(Workflow, input, context);

    private async Task<OrderResult> Workflow(OrderEvent order, IDurableContext ctx)
    {
        // Validate the order once per attempt, even when the step is retried
        var validated = await ctx.StepAsync(
            async (_, _) => await Validate(order),
            name: "validate-order",
            config: new StepConfig { Semantics = StepSemantics.AtMostOncePerRetry, SubType = "OrderValidation" });

        // Reserve each item, four at a time, and tolerate two failures
        var reservations = await ctx.MapAsync(
            validated.Items,
            async (child, item, index, items, _) => await child.StepAsync(
                async (_, _) => await ReserveItem(item),
                name: "reserve-item"),
            name: "reserve-items",
            config: new MapConfig<string>
            {
                NestingType = NestingType.Flat,
                CompletionConfig = new CompletionConfig { ToleratedFailureCount = 2 },
                MaxConcurrency = 4,
            });

        // Start fulfillment in another durable function, as a tenant
        var fulfillment = await ctx.InvokeAsync<object, object>(
            "tenant-fulfillment",
            new { orderId = validated.OrderId },
            name: "start-fulfillment",
            config: new InvokeConfig { TenantId = "tenant-abc-123" });

        // Settle the ledger in a child context that writes no record of its own
        var settlement = await ctx.RunInChildContextAsync<Settlement>(
            async (child, _) => await child.StepAsync(
                async (_, _) => await CloseLedger(),
                name: "close-ledger"),
            name: "settlement",
            config: new ChildContextConfig { NestingType = NestingType.Flat, SubType = "Settlement" });

        // Poll until the shipment is ready
        var shipment = await ctx.WaitForConditionAsync<int>(
            async (polls, _, _) => await Task.FromResult(polls + 1),
            new WaitForConditionConfig<int>
            {
                InitialState = 0,
                WaitStrategy = WaitStrategy.Fixed<int>(TimeSpan.FromSeconds(1), maxAttempts: 10, isDone: polls => polls >= 2),
            },
            name: "await-shipment");

        // Ask a manager to approve, and wait for the answer
        var callback = await ctx.CreateCallbackAsync<ApprovalResult>(name: "manager-approval");
        await ctx.StepAsync(
            async (_, _) => await NotifyManager(validated, callback.CallbackId),
            name: "notify-manager");
        var approval = await callback.GetResultAsync();

        // The .NET SDK has no retry block, so the payment is a plain step here
        var payment = await ctx.StepAsync(
            async (_, _) => await ChargePayment(validated),
            name: "charge-payment");

        // Pack the order and create its label at the same time
        var packed = ctx.StepAsync(
            async (_, _) => await PackOrder(),
            name: "pack-order");
        var label = ctx.InvokeAsync<object, object>(
            "ShippingFunction", new { orderId = validated.OrderId }, name: "create-label");
        await Task.WhenAll(packed, label);

        await ctx.StepAsync(
            async (_, _) => await SendConfirmation(),
            name: "send-confirmation");

        return new OrderResult
        {
            Status = approval.Approved ? "completed" : "rejected",
            OrderId = validated.OrderId,
            Reserved = reservations.SuccessCount,
            Fulfillment = fulfillment,
            Settlement = settlement,
            Payment = payment,
            Shipment = shipment,
            Packed = await packed,
            Label = await label,
        };
    }

    private static Task<OrderEvent> Validate(OrderEvent order) => Task.FromResult(order);

    private static Task<Reservation> ReserveItem(string item) => Task.FromResult(new Reservation { Item = item, Reserved = true });

    private static Task<Settlement> CloseLedger() => Task.FromResult(new Settlement { Closed = true });

    private static Task<Payment> ChargePayment(OrderEvent order) => Task.FromResult(new Payment { Charged = true, Total = order.Total });

    private static Task<Packing> PackOrder() => Task.FromResult(new Packing { Packed = true });

    private static Task<Notification> NotifyManager(OrderEvent order, string callbackId)
    {
        Console.WriteLine($"Awaiting approval for {order.OrderId}: {callbackId}");
        return Task.FromResult(new Notification { Notified = true });
    }

    private static Task<Confirmation> SendConfirmation() => Task.FromResult(new Confirmation { Sent = true });
}

public class OrderEvent
{
    public string OrderId { get; set; } = "";
    public string[] Items { get; set; } = [];
    public decimal Total { get; set; }
}

public class Reservation
{
    public string? Item { get; set; }
    public bool Reserved { get; set; }
}

public class Settlement
{
    public bool Closed { get; set; }
}

public class Payment
{
    public bool Charged { get; set; }
    public decimal Total { get; set; }
}

public class Packing
{
    public bool Packed { get; set; }
}

public class Notification
{
    public bool Notified { get; set; }
}

public class Confirmation
{
    public bool Sent { get; set; }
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
    public int Reserved { get; set; }
    public object? Fulfillment { get; set; }
    public Settlement? Settlement { get; set; }
    public Payment? Payment { get; set; }
    public int Shipment { get; set; }
    public Packing? Packed { get; set; }
    public object? Label { get; set; }
}
