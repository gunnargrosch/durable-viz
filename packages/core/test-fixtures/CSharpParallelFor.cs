using Amazon.Lambda.Core;
using Amazon.Lambda.DurableExecution;

namespace ParallelFor;

// Handwritten fixture for DV-62: Parallel.For and Parallel.ForAsync with durable calls in the callback are loops
// over a range.
public class Function
{
    public Task<DurableExecutionInvocationOutput> Handler(
        DurableExecutionInvocationInput input, ILambdaContext context)
        => DurableFunction.WrapAsync<Order, string>(Workflow, input, context);

    private async Task<string> Workflow(Order order, IDurableContext ctx)
    {
        // Literal bounds, an expression body
        Parallel.For(0, 3, i => ctx.StepAsync(async (_, _) => await ShardAsync(i), name: "shard"));

        // A count held in a property, an async callback with a block
        await Parallel.ForAsync(0, order.Count, async (n, token) =>
        {
            await ctx.StepAsync(async (_, _) => await PackAsync(n), name: "pack");
        });

        // No durable work: nothing to draw
        Parallel.For(0, 5, i => Console.WriteLine(i));

        return "done";
    }
}

public class Order { public int Count { get; set; } }
