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

        if (order.Premium)
        {
            await ctx.StepAsync(async (_, _) => true, name: "premium");
            if (order.Blocked)
            {
                return new OrderResult("blocked");
            }
        }

        await ctx.StepAsync(async (_, _) => true, name: "finish");
        return new OrderResult("ok");
    }
}
