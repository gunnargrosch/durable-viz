using Amazon.Lambda.Core;
using Amazon.Lambda.DurableExecution;
namespace BreakShapes;

// Handwritten fixture for DV-55: a break in a braced section, in an else-if chain, in a try with no durable work and in a switch with only a default,
// a switch in a loop, and a switch in an if.
public class Function
{
    public Task<DurableExecutionInvocationOutput> Handler(DurableExecutionInvocationInput input, ILambdaContext context)
        => DurableFunction.WrapAsync<Order, string>(Workflow, input, context);
    private async Task<string> Workflow(Order order, IDurableContext ctx)
    {
        foreach (var line in order.Lines)
        {
            switch (line.Kind)
            {
                case "a":
                {
                    await ctx.StepAsync(async (_, _) => await A1Async(line), name: "a1");
                    if (line.X)
                    {
                        break;
                    }
                    else if (line.Y)
                    {
                        continue;
                    }
                    await ctx.StepAsync(async (_, _) => await A2Async(line), name: "a2");
                    break;
                }
                case "b":
                    try
                    {
                        Legacy();
                        break;
                    }
                    catch (Exception)
                    {
                        await ctx.StepAsync(async (_, _) => await B1Async(line), name: "b1");
                        break;
                    }
                default:
                    if (line.Z) break;
                    await ctx.StepAsync(async (_, _) => await D1Async(line), name: "d1");
                    break;
            }
        }
        switch (order.Kind)
        {
            default:
                if (order.Z) break;
                await ctx.StepAsync(async (_, _) => await Z1Async(order), name: "z1");
                break;
        }
        if (order.Go)
        {
            switch (order.Kind)
            {
                case "q":
                    await ctx.StepAsync(async (_, _) => await Q1Async(order), name: "q1");
                    if (order.Z) break;
                    await ctx.StepAsync(async (_, _) => await Q2Async(order), name: "q2");
                    break;
                case "r":
                    return "r";
            }
            await ctx.StepAsync(async (_, _) => await Q3Async(order), name: "q3");
        }
        return "x";
    }
}

public class Order { public string Kind { get; set; } = ""; public bool Go { get; set; } public bool Z { get; set; } public List<Line> Lines { get; set; } = new(); }
public class Line { public string Kind { get; set; } = ""; public bool X { get; set; } public bool Y { get; set; } public bool Z { get; set; } }
