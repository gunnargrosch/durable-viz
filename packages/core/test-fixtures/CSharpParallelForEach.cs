using Amazon.Lambda.Core;
using Amazon.Lambda.DurableExecution;

namespace ParallelForEach;

// Handwritten fixture for DV-62: Parallel.ForEach and Parallel.ForEachAsync with durable calls in the
// callback are loops over the items.
public class Function
{
    public Task<DurableExecutionInvocationOutput> Handler(
        DurableExecutionInvocationInput input, ILambdaContext context)
        => DurableFunction.WrapAsync<Order, string>(Workflow, input, context);

    private async Task<string> Workflow(Order order, IDurableContext ctx)
    {
        // A synchronous callback with an expression body
        Parallel.ForEach(order.Items, item => ctx.StepAsync(async (_, _) => await LabelAsync(item), name: "label"));

        // An async callback with a block, options before it, and a return that ends one pass
        await Parallel.ForEachAsync(order.Items, new ParallelOptions { MaxDegreeOfParallelism = 4 }, async (item, token) =>
        {
            if (item.Done) return;
            await ctx.StepAsync(async (_, _) => await PackAsync(item), name: "pack");
            await ctx.WaitAsync(TimeSpan.FromSeconds(5), name: "settle");
        });

        // Items that are a call with a lambda of its own
        Parallel.ForEach(order.Items.Where(item => item.Ready), (item, state) =>
        {
            ctx.StepAsync(async (_, _) => await ShipAsync(item), name: "ship");
        });

        // No durable work in the callback: nothing to draw
        Parallel.ForEach(order.Items, item => Console.WriteLine(item));

        return "done";
    }
}

public class Order { public List<Item> Items { get; set; } = new(); }
public class Item { public bool Done { get; set; } public bool Ready { get; set; } }
