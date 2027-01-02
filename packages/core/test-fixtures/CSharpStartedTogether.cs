using Amazon.Lambda.Core;
using Amazon.Lambda.DurableExecution;

namespace StartedTogether;

// Handwritten fixture for DV-3: a durable call starts when it is called, so operations started one
// after another and awaited later run at the same time.
public class Function
{
    public Task<DurableExecutionInvocationOutput> Handler(
        DurableExecutionInvocationInput input, ILambdaContext context)
        => DurableFunction.WrapAsync<Order, OrderResult>(Workflow, input, context);

    private async Task<OrderResult> Workflow(Order order, IDurableContext ctx)
    {
        // Two child contexts started, then awaited one at a time
        var payment = ctx.RunInChildContextAsync<string>(
            async (child, _) => await child.StepAsync(async (_, _) => await ChargeAsync(order), name: "charge-card"),
            name: "payment");
        var inventory = ctx.RunInChildContextAsync<string>(
            async (child, _) => await child.StepAsync(async (_, _) => await ReserveAsync(order), name: "reserve-stock"),
            name: "inventory");
        var paid = await payment;
        var reserved = await inventory;
        await ctx.StepAsync(async (_, _) => await ShipAsync(order), name: "ship");

        // A step, a wait and an invoke, with a typed declaration
        Task<string> score = ctx.StepAsync(async (_, _) => await ScoreAsync(order), name: "score");
        var cooldown = ctx.WaitAsync(TimeSpan.FromMinutes(5), name: "cool-down");
        var verdict = ctx.InvokeAsync<string, string>("fraud-check", order.OrderId, name: "fraud-check");
        await cooldown;
        await score;
        await verdict;

        // One started early, then a step before its await: the started operation and the work in between, side by side (DV-68)
        var slow = ctx.StepAsync(async (_, _) => await SlowAsync(order), name: "slow");
        await ctx.StepAsync(async (_, _) => await PrepareAsync(order), name: "prepare");
        await slow;

        // Three started, two passed to a combinator: the combinator keeps them. quote-c is awaited after it, so the combinator is work in between: quote-c and the combinator are one group
        var quoteA = ctx.StepAsync(async (_, _) => await QuoteAsync("a"), name: "quote-a");
        var quoteB = ctx.StepAsync(async (_, _) => await QuoteAsync("b"), name: "quote-b");
        var quoteC = ctx.StepAsync(async (_, _) => await QuoteAsync("c"), name: "quote-c");
        await Task.WhenAll(quoteA, quoteB);
        await quoteC;

        // An operation between the starts and the awaits is one more branch of the group
        var packing = ctx.StepAsync(async (_, _) => await PackAsync(order), name: "pack");
        var labelling = ctx.StepAsync(async (_, _) => await LabelAsync(order), name: "label");
        await ctx.StepAsync(async (_, _) => await AuditAsync(order), name: "audit");
        await packing;
        await labelling;

        // A group closes at the last await among the starts: a start after the first await joins it while an earlier one still runs
        var first = ctx.StepAsync(async (_, _) => await OneAsync(order), name: "one");
        var second = ctx.StepAsync(async (_, _) => await TwoAsync(order), name: "two");
        await first;
        var third = ctx.StepAsync(async (_, _) => await ThreeAsync(order), name: "three");
        await second;
        await third;

        // Inside a child context
        await ctx.RunInChildContextAsync<string>(
            async (child, _) =>
            {
                var left = child.StepAsync(async (_, _) => await LeftAsync(order), name: "left");
                var right = child.StepAsync(async (_, _) => await RightAsync(order), name: "right");
                await left;
                await right;
                return "merged";
            },
            name: "merge");

        // Awaited inside a branch: left as it is
        var audit = ctx.StepAsync(async (_, _) => await AuditTrailAsync(order), name: "audit-trail");
        var notify = ctx.StepAsync(async (_, _) => await NotifyAsync(order), name: "notify");
        if (order.Express)
        {
            await audit;
        }
        await notify;

        // Never awaited: left as it is
        var ping = ctx.StepAsync(async (_, _) => await PingAsync(order), name: "ping");
        var pong = ctx.StepAsync(async (_, _) => await PongAsync(order), name: "pong");

        // Work between the starts and the last await runs with the group: one more branch, in order
        var scanA = ctx.StepAsync(async (_, _) => await ScanAAsync(order), name: "scan-a");
        var scanB = ctx.StepAsync(async (_, _) => await ScanBAsync(order), name: "scan-b");
        await ctx.StepAsync(async (_, _) => await LogScanAsync(order), name: "log-scan");
        if (order.Express)
        {
            await ctx.WaitAsync(TimeSpan.FromSeconds(5), name: "express-pause");
        }
        await scanA;
        await scanB;

        return new OrderResult();
    }
}

public class Order { public string OrderId { get; set; } = ""; public bool Express { get; set; } }
public class OrderResult { }
