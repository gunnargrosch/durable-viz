using Amazon.Lambda.Core;
using Amazon.Lambda.DurableExecution;

namespace SwitchBreak;

// Handwritten fixture for DV-55: `if (x) break;` inside a switch section leaves the switch, so what
// follows it in the section runs only when x doesn't hold.
public class Function
{
    public Task<DurableExecutionInvocationOutput> Handler(
        DurableExecutionInvocationInput input, ILambdaContext context)
        => DurableFunction.WrapAsync<Order, string>(Workflow, input, context);

    private async Task<string> Workflow(Order order, IDurableContext ctx)
    {
        // A guard that breaks, then work; a second guard, then more work
        switch (order.Kind)
        {
            case "ship":
                await ctx.StepAsync(async (_, _) => await PickAsync(order), name: "pick");
                if (order.Held) break;
                await ctx.StepAsync(async (_, _) => await ShipAsync(order), name: "ship");
                if (!order.Insured) break;
                await ctx.StepAsync(async (_, _) => await InsureAsync(order), name: "insure");
                break;
            case "refund":
                await ctx.StepAsync(async (_, _) => await RefundAsync(order), name: "refund");
                break;
        }

        // A break with work before it, in a block, and the rest after it
        switch (order.Kind)
        {
            case "audit":
                if (order.Quiet)
                {
                    await ctx.StepAsync(async (_, _) => await LogAsync(order), name: "log");
                    break;
                }
                await ctx.StepAsync(async (_, _) => await AlertAsync(order), name: "alert");
                break;
            default:
                await ctx.StepAsync(async (_, _) => await SkipAsync(order), name: "skip");
                break;
        }

        // In a loop, a guard that breaks leaves the switch and the loop goes on
        foreach (var line in order.Lines)
        {
            switch (line.Kind)
            {
                case "gift":
                    if (line.Wrapped) break;
                    await ctx.StepAsync(async (_, _) => await WrapAsync(line), name: "wrap");
                    break;
                default:
                    break;
            }
            await ctx.StepAsync(async (_, _) => await CountAsync(line), name: "count");
        }

        return "done";
    }
}

public class Order { public string Kind { get; set; } = ""; public bool Held { get; set; } public bool Insured { get; set; } public bool Quiet { get; set; } public List<Line> Lines { get; set; } = new(); }
public class Line { public string Kind { get; set; } = ""; public bool Wrapped { get; set; } }
