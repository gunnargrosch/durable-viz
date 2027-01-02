using Amazon.Lambda.Core;
using Amazon.Lambda.DurableExecution;

namespace BreakRegions;

// Handwritten fixture for DV-55: a break at any depth in a switch section leaves the switch, with more of the
// section after it, and a goto case jumps to the first node of the section it names.
public class Function
{
    public Task<DurableExecutionInvocationOutput> Handler(
        DurableExecutionInvocationInput input, ILambdaContext context)
        => DurableFunction.WrapAsync<Order, string>(Workflow, input, context);

    private async Task<string> Workflow(Order order, IDurableContext ctx)
    {
        // A break in a branch, in an else, in a loop and in a catch, with more of the section after it
        switch (order.Mode)
        {
            case "branch":
                await ctx.StepAsync(async (_, _) => await B1Async(order), name: "b1");
                if (order.Flag)
                {
                    await ctx.StepAsync(async (_, _) => await B2Async(order), name: "b2");
                    if (order.Stop) break;
                    await ctx.StepAsync(async (_, _) => await B3Async(order), name: "b3");
                }
                await ctx.StepAsync(async (_, _) => await B4Async(order), name: "b4");
                break;
            case "else":
                if (order.Flag)
                {
                    await ctx.StepAsync(async (_, _) => await E1Async(order), name: "e1");
                }
                else
                {
                    await ctx.StepAsync(async (_, _) => await E2Async(order), name: "e2");
                    break;
                }
                await ctx.StepAsync(async (_, _) => await E3Async(order), name: "e3");
                break;
            case "loop":
                foreach (var part in order.Parts)
                {
                    await ctx.StepAsync(async (_, _) => await L1Async(part), name: "l1");
                    if (part.Empty) break;
                    await ctx.StepAsync(async (_, _) => await L2Async(part), name: "l2");
                }
                await ctx.StepAsync(async (_, _) => await L3Async(order), name: "l3");
                break;
            case "catch":
                try
                {
                    await ctx.StepAsync(async (_, _) => await C1Async(order), name: "c1");
                }
                catch (InvalidOperationException)
                {
                    break;
                }
                await ctx.StepAsync(async (_, _) => await C2Async(order), name: "c2");
                break;
            default:
                await ctx.StepAsync(async (_, _) => await OtherAsync(order), name: "other");
                break;
        }
        await ctx.StepAsync(async (_, _) => await AfterSwitchAsync(order), name: "after-switch");

        // A break from an inner switch leaves the inner one only, and the outer one goes on
        switch (order.Kind)
        {
            case "x":
                await ctx.StepAsync(async (_, _) => await X1Async(order), name: "x1");
                switch (order.Mode)
                {
                    case "inner":
                        await ctx.StepAsync(async (_, _) => await N1Async(order), name: "n1");
                        if (order.Stop) break;
                        await ctx.StepAsync(async (_, _) => await N2Async(order), name: "n2");
                        break;
                    default:
                        await ctx.StepAsync(async (_, _) => await N3Async(order), name: "n3");
                        break;
                }
                await ctx.StepAsync(async (_, _) => await X2Async(order), name: "x2");
                if (order.Done) break;
                await ctx.StepAsync(async (_, _) => await X3Async(order), name: "x3");
                break;
            default:
                await ctx.StepAsync(async (_, _) => await Y1Async(order), name: "y1");
                break;
        }
        await ctx.StepAsync(async (_, _) => await AfterOuterAsync(order), name: "after-outer");

        // A switch in a loop: a break leaves the switch, the loop goes on
        foreach (var line in order.Lines)
        {
            switch (line.Kind)
            {
                case "gift":
                    await ctx.StepAsync(async (_, _) => await G1Async(line), name: "g1");
                    if (line.Wrapped) break;
                    await ctx.StepAsync(async (_, _) => await G2Async(line), name: "g2");
                    break;
                default:
                    break;
            }
            await ctx.StepAsync(async (_, _) => await CountAsync(line), name: "count");
        }

        // A switch that only has guards that break draws nothing
        switch (order.Mode)
        {
            case "a":
                if (order.Stop) break;
                break;
            default:
                break;
        }
        await ctx.StepAsync(async (_, _) => await FinishAsync(order), name: "finish");
        return "done";
    }
}

public class Order { public string Kind { get; set; } = ""; public string Mode { get; set; } = ""; public bool Flag { get; set; } public bool Stop { get; set; } public bool Done { get; set; } public List<Part> Parts { get; set; } = new(); public List<Line> Lines { get; set; } = new(); }
public class Part { public bool Empty { get; set; } }
public class Line { public string Kind { get; set; } = ""; public bool Wrapped { get; set; } }
