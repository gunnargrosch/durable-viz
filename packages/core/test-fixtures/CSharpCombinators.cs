/**
 * Task.WhenAll and Task.WhenAny over durable operations (C#).
 *
 * The .NET SDK has no combinators. Durable operations return hot Tasks that start at the call,
 * and the SDK documents Task.WhenAll / Task.WhenAny over them. Neither records anything.
 */

using Amazon.Lambda.Core;
using Amazon.Lambda.DurableExecution;

namespace OrderProcessor;

public class Function
{
    public Task<DurableExecutionInvocationOutput> Handler(
        DurableExecutionInvocationInput input, ILambdaContext context)
        => DurableFunction.WrapAsync<OrderEvent, OrderResult>(Workflow, input, context);

    private async Task<OrderResult> Workflow(OrderEvent order, IDurableContext ctx)
    {
        var validated = await ctx.StepAsync(
            async (_, _) => { await Task.CompletedTask; return "ok"; },
            name: "validate-order");

        // Inline members, split over lines
        var checks = await Task.WhenAll(
            ctx.StepAsync(async (_, _) => { await Task.CompletedTask; return 1; }, name: "check-inventory"),
            ctx.StepAsync(async (_, _) => { await Task.CompletedTask; return 2; }, name: "authorize-payment"),
            ctx.InvokeAsync<string, string>("fraud-check", order.OrderId, name: "fraud-check"));

        // Two calls on one line, one of them a combinator member
        await Task.WhenAll(ctx.StepAsync(async (_, _) => { await Task.CompletedTask; }, name: "email-customer"), ctx.StepAsync(async (_, _) => { await Task.CompletedTask; }, name: "email-warehouse"));

        // Hot tasks started first, raced later
        var quoteA = ctx.StepAsync(async (_, _) => { await Task.CompletedTask; return 1; }, name: "quote-carrier-a");
        var quoteB = ctx.StepAsync(async (_, _) => { await Task.CompletedTask; return 2; }, name: "quote-carrier-b");
        var cheapest = await Task.WhenAny(quoteA, quoteB);

        // A callback raced against a durable timer
        var approval = ctx.WaitForCallbackAsync<string>(
            submitter: async (id, c, _) => { await Task.CompletedTask; },
            name: "manager-approval");
        var timeout = ctx.WaitAsync(TimeSpan.FromHours(1), name: "approval-timeout");
        await Task.WhenAny(approval, timeout);

        // Collection forms
        var packing = ctx.StepAsync(async (_, _) => { await Task.CompletedTask; return 1; }, name: "pack-items");
        var labeling = ctx.StepAsync(async (_, _) => { await Task.CompletedTask; return 2; }, name: "print-label");
        var invoicing = ctx.StepAsync(async (_, _) => { await Task.CompletedTask; return 3; }, name: "issue-invoice");
        await Task.WhenAll(new[] { packing, labeling });
        await Task.WhenAll(new List<Task<int>> { invoicing });

        var notifySms = ctx.StepAsync(async (_, _) => { await Task.CompletedTask; }, name: "notify-sms");
        var notifyPush = ctx.StepAsync(async (_, _) => { await Task.CompletedTask; }, name: "notify-push");
        await Task.WhenAll([notifySms, notifyPush]);

        // Dynamic list: one step per line item
        var reservations = order.Items
            .Select(item => ctx.StepAsync(
                async (_, _) => { await Task.CompletedTask; return item.Sku; },
                name: $"reserve-{item.Sku}"))
            .ToList();
        await Task.WhenAll(reservations);

        // Not a durable operation: left alone
        await Task.WhenAll(Task.Run(() => Warm()), Task.Delay(10));

        // Unresolvable: the list is filled in a loop
        var shipments = new List<Task<string>>();
        foreach (var parcel in order.Parcels)
        {
            shipments.Add(ctx.StepAsync(async (_, _) => { await Task.CompletedTask; return parcel.Id; }, name: "ship-parcel"));
        }
        await Task.WhenAll(shipments);

        // Two durable calls on one line outside a combinator
        var stamp = ctx.StepAsync(async (_, _) => { await Task.CompletedTask; }, name: "stamp-order"); var audit = ctx.StepAsync(async (_, _) => { await Task.CompletedTask; }, name: "audit-order");
        await stamp; await audit;

        await ctx.StepAsync(async (_, _) => { await Task.CompletedTask; }, name: "fulfill-order");
        return new OrderResult();
    }
}
