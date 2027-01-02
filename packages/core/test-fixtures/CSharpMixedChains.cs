using Amazon.Lambda.Core;
using Amazon.Lambda.DurableExecution;

namespace MixedChains;

// Handwritten fixture for DV-53: an operation after a mix of &&, || and ?? runs under the exact logic
// of the operators before it.
public class Function
{
    public Task<DurableExecutionInvocationOutput> Handler(
        DurableExecutionInvocationInput input, ILambdaContext context)
        => DurableFunction.WrapAsync<Order, string>(Workflow, input, context);

    private async Task<string> Workflow(Order order, IDurableContext ctx)
    {
        // && binds tighter than ||: the operation runs unless a && b holds
        var one = order.A && order.B || await ctx.StepAsync<bool>(async (_, _) => await OneAsync(order), name: "one");

        // The operation is the right side of &&, which is the right side of ||
        var two = order.A || order.B && await ctx.StepAsync<bool>(async (_, _) => await TwoAsync(order), name: "two");

        // Several || in a row, then several && in a row
        var three = order.A || order.B || await ctx.StepAsync<bool>(async (_, _) => await ThreeAsync(order), name: "three");
        var four = order.A && order.B && await ctx.StepAsync<bool>(async (_, _) => await FourAsync(order), name: "four");

        // A group around the operation, and a ?? in the chain
        var five = order.A && (order.B || await ctx.StepAsync<bool>(async (_, _) => await FiveAsync(order), name: "five"));
        var six = order.Code ?? order.Alt ?? await ctx.StepAsync<string>(async (_, _) => await SixAsync(order), name: "six");

        // A chain in an if header
        if (order.A && order.B || await ctx.StepAsync<bool>(async (_, _) => await SevenAsync(order), name: "seven"))
        {
            await ctx.StepAsync(async (_, _) => await GoAsync(order), name: "go");
        }

        return "done";
    }
}

public class Order { public bool A { get; set; } public bool B { get; set; } public string? Code { get; set; } public string? Alt { get; set; } }
