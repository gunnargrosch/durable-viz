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
        await ctx.StepAsync(async (_, _) => order, name: "load");

        if (order.Vip)
        {
            await ctx.StepAsync(async (_, _) => true, name: "vip");
        }
        else
        {
            await ctx.StepAsync(async (_, _) => true, name: "reject");
            return new OrderResult("rejected");
        }

        if (order.Urgent)
        {
            await ctx.StepAsync(async (_, _) => true, name: "rush");
        }
        else
        {
            return new OrderResult("skipped");
        }

        await ctx.StepAsync(async (_, _) => true, name: "finish");
        return new OrderResult("ok");
    }
}
