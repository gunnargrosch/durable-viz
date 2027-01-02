using Amazon.Lambda.Core;
using Amazon.Lambda.DurableExecution;

namespace ConditionalOperators;

// Handwritten fixture for DV-53 and DV-59: an operation on the right of &&, || or ?? runs only
// sometimes, and an operation in a condition runs before the condition is decided.
public class Function
{
    public Task<DurableExecutionInvocationOutput> Handler(
        DurableExecutionInvocationInput input, ILambdaContext context)
        => DurableFunction.WrapAsync<Order, string>(Workflow, input, context);

    private async Task<string> Workflow(Order order, IDurableContext ctx)
    {
        // On the right of &&, ||, ?? and ??=
        var verified = order.Ok && await ctx.StepAsync<bool>(async (_, _) => await VerifyAsync(order), name: "verify");
        var code = order.Code ?? await ctx.StepAsync<string>(async (_, _) => await LookupAsync(order), name: "lookup-code");
        var waived = order.Waived || await ctx.StepAsync<bool>(async (_, _) => await WaiverAsync(order), name: "check-waiver");
        order.Token ??= await ctx.StepAsync<string>(async (_, _) => await IssueAsync(order), name: "issue-token");

        // On one side of ?:, and a chain of &&
        var label = order.Express ? await ctx.StepAsync<string>(async (_, _) => await LabelAsync(order), name: "express-label") : "standard";
        var rate = order.Express ? "flat" : await ctx.StepAsync<string>(async (_, _) => await QuoteAsync(order), name: "quote-rate");
        var deep = order.Ok && order.Paid && await ctx.StepAsync<bool>(async (_, _) => await DeepAsync(order), name: "deep-check");

        // Passed as an argument of a call that is itself conditional
        Record(order.Ok && Format(await ctx.StepAsync<string>(async (_, _) => await NoteAsync(order), name: "note")));

        // An operation in the condition of an if, an else if, a while or a foreach
        if (await ctx.StepAsync<bool>(async (_, _) => await FraudAsync(order), name: "fraud-check"))
        {
            await ctx.StepAsync(async (_, _) => await HoldAsync(order), name: "hold");
        }
        else if (order.Vip && await ctx.StepAsync<bool>(async (_, _) => await VipAsync(order), name: "vip-check"))
        {
            await ctx.StepAsync(async (_, _) => await UpgradeAsync(order), name: "upgrade");
        }
        else
        {
            await ctx.StepAsync(async (_, _) => await ShipAsync(order), name: "ship");
        }

        while (await ctx.StepAsync<bool>(async (_, _) => await MoreAsync(order), name: "more-work"))
        {
            await ctx.StepAsync(async (_, _) => await WorkAsync(order), name: "do-work");
        }

        foreach (var item in await ctx.StepAsync<List<string>>(async (_, _) => await ListAsync(order), name: "list-items"))
        {
            await ctx.StepAsync(async (_, _) => await HandleAsync(item), name: "handle-item");
        }

        return label + rate;
    }
}

public class Order { public bool Ok { get; set; } public bool Paid { get; set; } public bool Waived { get; set; } public bool Express { get; set; } public bool Vip { get; set; } public string? Code { get; set; } public string? Token { get; set; } }
