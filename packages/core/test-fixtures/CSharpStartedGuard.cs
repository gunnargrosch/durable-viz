using Amazon.Lambda.Core;
using Amazon.Lambda.DurableExecution;

namespace StartedGuard;

// DV-3: a guard between two starts, so the start after it may not run.
public class Function
{
    public Task<DurableExecutionInvocationOutput> Handler(DurableExecutionInvocationInput input, ILambdaContext context)
        => DurableFunction.WrapAsync<Order, string>(Workflow, input, context);

    private async Task<string> Workflow(Order order, IDurableContext ctx)
    {
        var audit = ctx.StepAsync(async (_, _) => 0, name: "audit");
        if (order.Skip) return "skipped";
        var charge = ctx.StepAsync(async (_, _) => 1, name: "charge");
        var reserve = ctx.StepAsync(async (_, _) => 2, name: "reserve");
        await audit;
        await charge;
        await reserve;
        return "ok";
    }
}
