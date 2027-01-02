using Amazon.Lambda.Core;
using Amazon.Lambda.DurableExecution;

namespace SwitchGoto;

// Handwritten fixture for DV-55: `goto case` and `goto default` in a switch section jump to the first node of
// the section they name, at the end of a section and deeper in it. A section with no durable work has no node to
// jump to, so its goto is drawn as leaving the switch.
public class Function
{
    public Task<DurableExecutionInvocationOutput> Handler(
        DurableExecutionInvocationInput input, ILambdaContext context)
        => DurableFunction.WrapAsync<Order, string>(Workflow, input, context);

    private async Task<string> Workflow(Order order, IDurableContext ctx)
    {
        switch (order.Level)
        {
            case 1:
                await ctx.StepAsync(async (_, _) => await BasicAsync(order), name: "basic");
                goto case 2;
            case 2:
                await ctx.StepAsync(async (_, _) => await ExtraAsync(order), name: "extra");
                if (order.Quick) goto default;
                await ctx.StepAsync(async (_, _) => await PremiumAsync(order), name: "premium");
                break;
            case 3:
                await ctx.StepAsync(async (_, _) => await AuditAsync(order), name: "audit");
                if (order.Repeat)
                {
                    await ctx.StepAsync(async (_, _) => await NoteAsync(order), name: "note");
                    goto case 1;
                }
                goto case 4;
            case 4:
                goto default;
            default:
                await ctx.StepAsync(async (_, _) => await FallbackAsync(order), name: "fallback");
                break;
        }
        await ctx.StepAsync(async (_, _) => await FinishAsync(order), name: "finish");
        return "done";
    }
}

public class Order { public int Level { get; set; } public bool Quick { get; set; } public bool Repeat { get; set; } }
