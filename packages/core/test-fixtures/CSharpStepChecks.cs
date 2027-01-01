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
        var validated = await ctx.StepAsync(async (_, _) =>
        {
            if (string.IsNullOrEmpty(order.Id))
            {
                throw new ArgumentException("missing id");
            }
            if (order.Total <= 0) throw new ArgumentException("bad total");
            return Validate(order);
        }, name: "validate-order");

        var charge = await ctx.StepAsync(
            async (_, _) => await ChargeAsync(validated),
            name: "charge",
            config: new StepConfig
            {
                RetryStrategy = RetryStrategy.Create((ex, attempt) =>
                {
                    if (attempt >= 3) return RetryDecision.Stop();
                    if (ex is ArgumentException) return RetryDecision.Stop();
                    return RetryDecision.Retry(TimeSpan.FromSeconds(attempt));
                })
            });

        var status = await ctx.WaitForConditionAsync(
            async (state, _) => await CheckAsync(state),
            new WaitForConditionConfig<string>
            {
                InitialState = "pending",
                WaitStrategy = (state, attempt) =>
                {
                    if (state == "done") return WaitDecision.Stop();
                    if (attempt > 5) throw new TimeoutException("gave up");
                    return WaitDecision.Continue(TimeSpan.FromSeconds(30));
                }
            },
            name: "poll-status");

        if (status == "failed")
        {
            return new OrderResult("failed");
        }

        await ctx.StepAsync(async (_, _) => await ShipAsync(order), name: "ship");
        return new OrderResult("ok");
    }

    private static string Validate(OrderEvent order)
    {
        if (order.Items.Count == 0) throw new InvalidOperationException("empty");
        return order.Id;
    }
}
