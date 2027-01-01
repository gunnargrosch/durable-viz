/**
 * Task.WhenAll over operations started in an enclosing block (C#).
 */

using Amazon.Lambda.Core;
using Amazon.Lambda.DurableExecution;

namespace Billing;

public class Function
{
    public Task<DurableExecutionInvocationOutput> Handler(DurableExecutionInvocationInput input, ILambdaContext context)
        => DurableFunction.WrapAsync<Order, string>(Workflow, input, context);

    private async Task<string> Workflow(Order order, IDurableContext ctx)
    {
        // Started in the function body, combined inside try
        var charge = ctx.StepAsync(async (_, _) => { await Task.CompletedTask; return 1; }, name: "charge-card");
        var notify = ctx.StepAsync(async (_, _) => { await Task.CompletedTask; return 2; }, name: "notify-customer");
        try
        {
            await Task.WhenAll(charge, notify);
        }
        catch (Exception)
        {
            await ctx.StepAsync(async (_, _) => { await Task.CompletedTask; return 0; }, name: "compensate");
        }

        // Started in the function body, combined inside if
        var audit = ctx.StepAsync(async (_, _) => { await Task.CompletedTask; return 3; }, name: "audit-order");
        var archive = ctx.StepAsync(async (_, _) => { await Task.CompletedTask; return 4; }, name: "archive-order");
        if (order.Urgent)
        {
            await Task.WhenAll(audit, archive);
        }

        // A variable declared again in a nested block: the nearest declaration wins
        var label = ctx.StepAsync(async (_, _) => { await Task.CompletedTask; return 5; }, name: "outer-label");
        if (order.Urgent)
        {
            var label = ctx.StepAsync(async (_, _) => { await Task.CompletedTask; return 6; }, name: "inner-label");
            await Task.WhenAll(label);
        }

        // Started in a loop, combined after it: stays unresolved
        Task<int> pending = null;
        foreach (var item in order.Items)
        {
            pending = ctx.StepAsync(async (_, _) => { await Task.CompletedTask; return 7; }, name: "loop-item");
        }
        try
        {
            await Task.WhenAll(pending);
        }
        catch (Exception)
        {
            await ctx.StepAsync(async (_, _) => { await Task.CompletedTask; return 0; }, name: "loop-compensate");
        }

        // One member started outside, one inline
        var reserve = ctx.StepAsync(async (_, _) => { await Task.CompletedTask; return 8; }, name: "reserve-stock");
        try
        {
            await Task.WhenAll(reserve, ctx.StepAsync(async (_, _) => { await Task.CompletedTask; return 9; }, name: "hold-payment"));
        }
        catch (Exception)
        {
            await ctx.StepAsync(async (_, _) => { await Task.CompletedTask; return 0; }, name: "release");
        }

        return "done";
    }
}
