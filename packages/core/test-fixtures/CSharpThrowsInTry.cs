using Amazon.Lambda.Core;
using Amazon.Lambda.DurableExecution;

namespace ThrowsInTry;

// Handwritten fixture for DV-47, DV-48 and DV-60: an error thrown inside a try block goes to its catch,
// a branch that ends after an if with work still ends, and a finally block runs after a catch that returns.
public class Function
{
    public Task<DurableExecutionInvocationOutput> Handler(
        DurableExecutionInvocationInput input, ILambdaContext context)
        => DurableFunction.WrapAsync<Order, string>(Workflow, input, context);

    private async Task<string> Workflow(Order order, IDurableContext ctx)
    {
        // A guard that throws, and a branch that ends with a throw, inside a try block
        try
        {
            if (order.Invalid) throw new ArgumentException("invalid");
            await ctx.StepAsync(async (_, _) => await ChargeAsync(order), name: "charge");
            if (order.Fraud)
            {
                await ctx.StepAsync(async (_, _) => await FlagAsync(order), name: "flag");
                throw new FraudException();
            }
            await ctx.StepAsync(async (_, _) => await CaptureAsync(order), name: "capture");
        }
        catch (ArgumentException)
        {
            await ctx.StepAsync(async (_, _) => await RejectAsync(order), name: "reject");
        }
        catch (FraudException)
        {
            throw;
        }

        // A catch that throws goes to the try around it, and a catch that rethrows with no work too
        try
        {
            try
            {
                await ctx.StepAsync(async (_, _) => await InnerAsync(order), name: "inner");
            }
            catch (InnerException)
            {
                await ctx.StepAsync(async (_, _) => await RepairAsync(order), name: "repair");
                throw new OuterException();
            }
            catch (OtherException)
            {
                throw;
            }
        }
        catch (OuterException)
        {
            await ctx.StepAsync(async (_, _) => await EscalateAsync(order), name: "escalate");
        }

        // A catch that returns runs the finally block, and its when filter is shown, cut short
        try
        {
            await ctx.StepAsync(async (_, _) => await HoldAsync(order), name: "hold");
        }
        catch (CallbackException) when (order.TimedOut)
        {
            await ctx.StepAsync(async (_, _) => await ExpireAsync(order), name: "expire");
            return "expired";
        }
        catch (StepException ex) when (ex.Code == 409 && ex.Retryable && order.Attempts > 2)
        {
            throw;
        }
        finally
        {
            await ctx.StepAsync(async (_, _) => await UnlockAsync(order), name: "unlock");
        }

        // A try with a finally and no catch is not a group, and a guard that throws leaves the workflow
        try
        {
            if (order.Locked) throw new InvalidOperationException("locked");
            await ctx.StepAsync(async (_, _) => await AuditAsync(order), name: "audit");
        }
        finally
        {
            await ctx.StepAsync(async (_, _) => await FlushAsync(order), name: "flush");
        }

        // A try block and a catch clause that end with a return after an if or a loop with work
        try
        {
            if (order.Gift)
            {
                await ctx.StepAsync(async (_, _) => await WrapAsync(order), name: "wrap");
            }
            return "done";
        }
        catch (PackException)
        {
            foreach (var part in order.Parts)
            {
                await ctx.StepAsync(async (_, _) => await UnpackAsync(part), name: "unpack");
            }
            return "failed";
        }
    }
}

public class Order { public bool Invalid { get; set; } public bool Fraud { get; set; } public bool TimedOut { get; set; } public bool Locked { get; set; } public bool Gift { get; set; } public int Attempts { get; set; } public List<string> Parts { get; set; } = new(); }
