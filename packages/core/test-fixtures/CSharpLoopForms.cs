using Amazon.Lambda.Core;
using Amazon.Lambda.DurableExecution;

namespace LoopForms;

// Handwritten fixture for DV-62, DV-58 and DV-54: loops without braces, on one line, as ForEach
// callbacks, branches and combinator members added in a loop, and an else that only continues.
public class Function
{
    public Task<DurableExecutionInvocationOutput> Handler(
        DurableExecutionInvocationInput input, ILambdaContext context)
        => DurableFunction.WrapAsync<Order, string>(Workflow, input, context);

    private async Task<string> Workflow(Order order, IDurableContext ctx)
    {
        // A body with no braces, on the next line and on the same line
        foreach (var item in order.Items)
            await ctx.StepAsync(async (_, _) => await PickAsync(item), name: "pick");
        for (var i = 0; i < 3; i++) await ctx.WaitAsync(TimeSpan.FromSeconds(30), name: "pause");
        while (order.More) await ctx.StepAsync(async (_, _) => await DrainAsync(order), name: "drain");

        // A body with braces on one line, and a body that is an if with no braces
        foreach (var item in order.Items) { await ctx.StepAsync(async (_, _) => await PackAsync(item), name: "pack"); }
        foreach (var item in order.Items)
            if (item.Fragile) await ctx.StepAsync(async (_, _) => await PadAsync(item), name: "pad");

        // ForEach callbacks: an expression, and a block where a return ends one pass
        order.Items.ForEach(item => ctx.StepAsync(async (_, _) => await LabelAsync(item), name: "label"));
        order.Items.ForEach(async item =>
        {
            if (item.Done) return;
            await ctx.StepAsync(async (_, _) => await ShipAsync(item), name: "ship");
        });

        // An else that only continues goes back to the loop
        foreach (var item in order.Items)
        {
            if (item.Ready)
            {
                await ctx.StepAsync(async (_, _) => await ReleaseAsync(item), name: "release");
            }
            else
            {
                continue;
            }
            await ctx.StepAsync(async (_, _) => await ConfirmAsync(item), name: "confirm");
        }

        // Branches added in a loop are dynamic
        var fanout = ctx.CreateParallel<string>(name: "fanout");
        foreach (var region in order.Regions)
        {
            fanout.Branch<string>($"region-{region}", async (child, _) => await child.StepAsync(async (_, _) => await DeployAsync(region), name: "deploy"));
        }
        await fanout.WaitAsync();

        // A combinator over a list filled in a loop: the loop's operation is its dynamic member
        var scans = new List<Task<string>>();
        foreach (var file in order.Files)
        {
            scans.Add(ctx.StepAsync<string>(async (_, _) => await ScanAsync(file), name: $"scan-{file}"));
        }
        await Task.WhenAll(scans);

        return "done";
    }
}

public class Order { public bool More { get; set; } public List<Item> Items { get; set; } = new(); public List<string> Regions { get; set; } = new(); public List<string> Files { get; set; } = new(); }
public class Item { public bool Fragile { get; set; } public bool Done { get; set; } public bool Ready { get; set; } }
