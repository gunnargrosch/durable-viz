using Amazon.Lambda.Core;
using Amazon.Lambda.DurableExecution;

namespace FinallyOnce;

// Handwritten fixture for DV-60 (round 3): a try with no durable work and a durable catch draws its finally once
// when the paths leave differently, and a finally that ends with return or throw ends the run on every path.
public class Function
{
    public Task<DurableExecutionInvocationOutput> Handler(
        DurableExecutionInvocationInput input, ILambdaContext context)
        => DurableFunction.WrapAsync<Order, string>(Workflow, input, context);

    private async Task<string> Workflow(Order order, IDurableContext ctx)
    {
        // The try block throws and the catch carries on
        try
        {
            Load(order);
            throw new InvalidOperationException("bad");
        }
        catch (LoadException)
        {
            await ctx.StepAsync(async (_, _) => await RetryAsync(order), name: "retry");
        }
        finally
        {
            await ctx.StepAsync(async (_, _) => await ReleaseAsync(order), name: "release");
        }

        // Two catches, the first returns, the try block returns at its end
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
        catch (TimeoutException)
        {
            await ctx.StepAsync(async (_, _) => await WaitAgainAsync(order), name: "wait-again");
        }
        finally
        {
            await ctx.StepAsync(async (_, _) => await TidyAsync(order), name: "tidy");
        }

        // In a loop: the try block ends with a continue, the catch carries on
        foreach (var line in order.Lines)
        {
            try
            {
                Scan(line);
                continue;
            }
            catch (ScanException)
            {
                await ctx.StepAsync(async (_, _) => await FlagAsync(line), name: "flag");
            }
            finally
            {
                await ctx.StepAsync(async (_, _) => await CloseAsync(line), name: "close");
            }
        }

        // A finally that ends with a return overrides the path
        try
        {
            await ctx.StepAsync(async (_, _) => await ChargeAsync(order), name: "charge");
        }
        catch (PayException)
        {
            await ctx.StepAsync(async (_, _) => await VoidAsync(order), name: "void");
        }
        finally
        {
            await ctx.StepAsync(async (_, _) => await AuditAsync(order), name: "audit");
            return "audited";
        }
    }
}

public class Order { public List<Line> Lines { get; set; } = new(); }
public class Line { public bool Skip { get; set; } }
