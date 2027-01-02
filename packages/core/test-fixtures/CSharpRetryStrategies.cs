using Amazon.Lambda.Core;
using Amazon.Lambda.DurableExecution;

namespace RetryStrategies;

// Handwritten fixture for DV-61: the .NET SDK has no onPause hook and no pausing retry decision, and no
// handler-level default retry strategy, so no operation here can pause the execution.
public class Function
{
    public Task<DurableExecutionInvocationOutput> Handler(
        DurableExecutionInvocationInput input, ILambdaContext context)
        => DurableFunction.WrapAsync<Order, string>(Workflow, input, context);

    private async Task<string> Workflow(Order order, IDurableContext ctx)
    {
        await ctx.StepAsync(async (_, _) => await PlainAsync(order), name: "plain");
        await ctx.StepAsync(
            async (_, _) => await BackoffAsync(order),
            name: "backoff",
            config: new StepConfig { RetryStrategy = RetryStrategy.Exponential(maxAttempts: 5, initialDelay: TimeSpan.FromMinutes(10)) });
        await ctx.StepAsync(
            async (_, _) => await LaterAsync(order),
            name: "later",
            config: new StepConfig { RetryStrategy = RetryStrategy.FromDelegate((ex, attempt) => RetryDecision.RetryAfter(TimeSpan.FromHours(1))) });
        await ctx.WaitForCallbackAsync<string>(
            async (callbackId, _, _) => await SendAsync(callbackId),
            name: "approval",
            config: new WaitForCallbackConfig { RetryStrategy = RetryStrategy.Transient });
        return "done";
    }
}

public class Order { }
