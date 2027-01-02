using Amazon.Lambda.Core;
using Amazon.Lambda.DurableExecution;

namespace StartedSingle;

// DV-68: one start. With work before its await it is drawn side by side with that work; with nothing
// before its await, or only work after a condition, it stays a plain node.
public class Function
{
    public Task<DurableExecutionInvocationOutput> Handler(DurableExecutionInvocationInput input, ILambdaContext context)
        => DurableFunction.WrapAsync<Order, string>(Workflow, input, context);

    private async Task<string> Workflow(Order order, IDurableContext ctx)
    {
        // Nothing between the start and its await: a plain node
        var only = ctx.StepAsync(async (_, _) => 0, name: "only");
        await only;

        // The work comes after a condition, so it doesn't run with the start
        var early = ctx.StepAsync(async (_, _) => 1, name: "early");
        if (order.Rush)
        {
            await ctx.StepAsync(async (_, _) => 2, name: "in-if");
        }
        await ctx.StepAsync(async (_, _) => 3, name: "late");
        await early;

        // The work before the condition runs with the start; the condition stays after the group
        var slow = ctx.StepAsync(async (_, _) => 4, name: "slow");
        await ctx.StepAsync(async (_, _) => 5, name: "before");
        if (order.Rush)
        {
            await ctx.StepAsync(async (_, _) => 6, name: "after-if");
        }
        await slow;
        return "ok";
    }
}
