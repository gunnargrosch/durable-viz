using Amazon.Lambda.Core;
using Amazon.Lambda.DurableExecution;

namespace Orders;

public class Function
{
    public Task<DurableExecutionInvocationOutput> Handler(
        DurableExecutionInvocationInput input, ILambdaContext context)
        => DurableFunction.WrapAsync<OrderEvent, OrderResult>(Workflow, input, context);

    private async Task<OrderResult> Workflow(OrderEvent order, IDurableContext ctx)
    {
        var orderId = order.Id != null
            ? order.Id
            : await ctx.StepAsync(async (_, _) => Guid.NewGuid().ToString(), name: "generate-order-id");

        var label = order.Express ? await ctx.StepAsync(async (_, _) => "fast", name: "label-express") : "standard";

        await ctx.StepAsync(async (_, _) => await ShipAsync(orderId, label), name: "ship");
        return new OrderResult(orderId);
    }
}
