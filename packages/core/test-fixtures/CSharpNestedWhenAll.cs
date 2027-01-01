using Amazon.Lambda.Core;
using Amazon.Lambda.DurableExecution;

namespace Orders;

public class Function
{
    public Task<DurableExecutionInvocationOutput> Handler(DurableExecutionInvocationInput input, ILambdaContext context)
        => DurableFunction.WrapAsync<OrderEvent, OrderResult>(Workflow, input, context);

    private async Task<OrderResult> Workflow(OrderEvent order, IDurableContext ctx)
    {
        await Task.WhenAll(
            Task.WhenAll(
                ctx.StepAsync(async (_, _) => { await Task.CompletedTask; return 1; }, name: "reserve-stock"),
                ctx.StepAsync(async (_, _) => { await Task.CompletedTask; return 2; }, name: "hold-payment")),
            ctx.StepAsync(async (_, _) => { await Task.CompletedTask; return 3; }, name: "book-courier"));

        await ctx.StepAsync(async (_, _) => { await Task.CompletedTask; }, name: "confirm-order");
        return new OrderResult();
    }
}
