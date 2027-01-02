using Amazon.Lambda.Core;
using Amazon.Lambda.DurableExecution;

namespace FinallyPaths;

// Handwritten fixture for DV-60: the finally block is drawn once, and a return or throw in the try
// block or a catch goes through it.
public class Function
{
    public Task<DurableExecutionInvocationOutput> Handler(
        DurableExecutionInvocationInput input, ILambdaContext context)
        => DurableFunction.WrapAsync<Order, string>(Workflow, input, context);

    private async Task<string> Workflow(Order order, IDurableContext ctx)
    {
        // A return in the try block, and a catch that returns
        try
        {
            await ctx.StepAsync(async (_, _) => await ChargeAsync(order), name: "charge");
            if (order.Free) return "free";
            await ctx.StepAsync(async (_, _) => await CaptureAsync(order), name: "capture");
        }
        catch (ChargeException)
        {
            await ctx.StepAsync(async (_, _) => await VoidAsync(order), name: "void");
            return "failed";
        }
        finally
        {
            await ctx.StepAsync(async (_, _) => await ReleaseAsync(order), name: "release");
        }

        // A try with only a finally: a guard that returns goes through the finally
        try
        {
            if (order.Locked) return "locked";
            await ctx.StepAsync(async (_, _) => await AuditAsync(order), name: "audit");
        }
        finally
        {
            await ctx.StepAsync(async (_, _) => await FlushAsync(order), name: "flush");
        }

        // A try with only a finally and no way out before its end stays flat
        try
        {
            await ctx.StepAsync(async (_, _) => await ScanAsync(order), name: "scan");
        }
        finally
        {
            await ctx.StepAsync(async (_, _) => await CloseAsync(order), name: "close");
        }

        // No durable work in the try, a durable catch that carries on, and a return in the try block
        try
        {
            Validate(order);
            if (order.Skip) return "skipped";
        }
        catch (ValidationException)
        {
            await ctx.StepAsync(async (_, _) => await RepairAsync(order), name: "repair");
        }
        finally
        {
            await ctx.StepAsync(async (_, _) => await LogAsync(order), name: "log");
        }

        // No durable work in the try, a durable catch that carries on, and a return at the end of the try block:
        // the try path and the catch path leave differently, so each gets its own copy of the finally block
        try
        {
            Load(order);
            return "loaded";
        }
        catch (LoadException)
        {
            await ctx.StepAsync(async (_, _) => await RetryAsync(order), name: "retry");
        }
        finally
        {
            await ctx.StepAsync(async (_, _) => await ReleaseLoadAsync(order), name: "release-load");
        }

        if (order.Quick)
        {
            // No durable work in the try or the catch, and a return at the end of the try block
            try
            {
                Prepare(order);
                return "prepared";
            }
            finally
            {
                await ctx.StepAsync(async (_, _) => await DropAsync(order), name: "drop");
            }
        }

        // No durable work in the try, a durable catch that returns, and a return at the end of the try block
        try
        {
            Check(order);
            return "checked";
        }
        catch (CheckException)
        {
            await ctx.StepAsync(async (_, _) => await RejectAsync(order), name: "reject");
            return "rejected";
        }
        finally
        {
            await ctx.StepAsync(async (_, _) => await TidyAsync(order), name: "tidy");
        }
    }
}

public class Order { public bool Free { get; set; } public bool Locked { get; set; } public bool Skip { get; set; } public bool Quick { get; set; } }
