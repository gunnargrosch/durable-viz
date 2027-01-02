using Amazon.Lambda.Core;
using Amazon.Lambda.DurableExecution;

namespace TernaryInBrackets;

// Handwritten fixture for DV-53: a ternary in brackets on the right of &&, || or ??, so the operation needs both conditions.
public class Function
{
    public Task<DurableExecutionInvocationOutput> Handler(
        DurableExecutionInvocationInput input, ILambdaContext context)
        => DurableFunction.WrapAsync<Order, string>(Workflow, input, context);

    private async Task<string> Workflow(Order order, IDurableContext ctx)
    {
        var ok = order.Ok && (order.Express ? await ctx.StepAsync<bool>(async (_, _) => await FastAsync(order), name: "fast") : false);
        var no = order.Ok && (order.Express ? true : await ctx.StepAsync<bool>(async (_, _) => await SlowAsync(order), name: "slow"));
        var any = order.Waived || (order.Express ? await ctx.StepAsync<bool>(async (_, _) => await WaiveAsync(order), name: "waive") : false);
        var code = order.Code ?? (order.Express ? "x" : await ctx.StepAsync<string>(async (_, _) => await CodeAsync(order), name: "code"));
        return "done";
    }
}

public class Order { public bool Ok { get; set; } public bool Express { get; set; } public bool Waived { get; set; } public string? Code { get; set; } }
