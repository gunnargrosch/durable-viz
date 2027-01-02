using Amazon.Lambda.Core;
using Amazon.Lambda.DurableExecution;

namespace SwitchStatements;

// Handwritten fixture for DV-55: a switch statement or expression with durable calls is one condition per
// section or arm, and a break in a switch inside a loop leaves the switch, not the loop.
public class Function
{
    public Task<DurableExecutionInvocationOutput> Handler(
        DurableExecutionInvocationInput input, ILambdaContext context)
        => DurableFunction.WrapAsync<Order, string>(Workflow, input, context);

    private async Task<string> Workflow(Order order, IDurableContext ctx)
    {
        // A switch statement: stacked labels, a section with no work, a return, a pattern and a default
        switch (order.Kind)
        {
            case "express":
                await ctx.StepAsync(async (_, _) => await ExpressAsync(order), name: "express");
                break;
            case "bulk":
            case "pallet":
                await ctx.StepAsync(async (_, _) => await BulkAsync(order), name: "bulk");
                await ctx.WaitAsync(TimeSpan.FromMinutes(1), name: "settle");
                break;
            case "digital":
                break;
            case "void":
                return "void";
            case Gift gift when gift.Wrapped:
                await ctx.StepAsync(async (_, _) => await WrapAsync(order), name: "wrap");
                break;
            default:
                await ctx.StepAsync(async (_, _) => await StandardAsync(order), name: "standard");
                break;
        }

        // A switch in a loop: a break leaves the switch, a continue goes to the next item
        foreach (var item in order.Items)
        {
            switch (item.Type)
            {
                case 1:
                    await ctx.StepAsync(async (_, _) => await OneAsync(item), name: "one");
                    break;
                case 2:
                    continue;
                case 3:
                    await ctx.StepAsync(async (_, _) => await ThreeAsync(item), name: "three");
                    break;
            }
            await ctx.StepAsync(async (_, _) => await RecordAsync(item), name: "record");
        }

        // A durable call in the switch value comes first
        switch (await ctx.StepAsync<string>(async (_, _) => await ClassifyAsync(order), name: "classify"))
        {
            case "a":
                await ctx.StepAsync(async (_, _) => await HandleAAsync(order), name: "handle-a");
                break;
            default:
                await ctx.StepAsync(async (_, _) => await HandleOtherAsync(order), name: "handle-other");
                break;
        }

        // A switch expression: an arm with no work, a when guard and a default that throws
        var label = order.Kind switch
        {
            "a" => await ctx.StepAsync<string>(async (_, _) => await LabelAAsync(order), name: "label-a"),
            "b" => "fixed",
            "c" when order.Rush => await ctx.StepAsync<string>(async (_, _) => await LabelCAsync(order), name: "label-c"),
            _ => throw new InvalidOperationException("unknown kind"),
        };

        return label;
    }
}

public class Order { public string Kind { get; set; } = ""; public bool Rush { get; set; } public List<Item> Items { get; set; } = new(); }
public class Item { public int Type { get; set; } }
