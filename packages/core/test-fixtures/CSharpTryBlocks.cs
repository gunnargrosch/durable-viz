using Amazon.Lambda.Core;
using Amazon.Lambda.DurableExecution;

namespace TryBlocks;

// Handwritten fixture for DV-38: each try is drawn as a group with an error edge per catch clause.
public class Function
{
    public Task<DurableExecutionInvocationOutput> Handler(
        DurableExecutionInvocationInput input, ILambdaContext context)
        => DurableFunction.WrapAsync<Order, OrderResult>(Workflow, input, context);

    private async Task<OrderResult> Workflow(Order order, IDurableContext ctx)
    {
        // One catch with work, and the run carries on
        try
        {
            await ctx.StepAsync(async (_, _) => await ChargeAsync(order), name: "charge");
            await ctx.StepAsync(async (_, _) => await CaptureAsync(order), name: "capture");
        }
        catch (PaymentException)
        {
            await ctx.StepAsync(async (_, _) => await RefundAsync(order), name: "refund");
        }

        // A catch that rethrows after work
        try
        {
            await ctx.StepAsync(async (_, _) => await ReserveAsync(order), name: "reserve");
        }
        catch (StockException)
        {
            await ctx.StepAsync(async (_, _) => await ReleaseAsync(order), name: "release");
            throw;
        }

        // An empty catch that rethrows
        try
        {
            await ctx.StepAsync(async (_, _) => await PackAsync(order), name: "pack");
        }
        catch (PackException ex)
        {
            Console.WriteLine(ex.Message);
            throw;
        }

        // An empty catch that swallows
        try
        {
            await ctx.StepAsync(async (_, _) => await NotifyAsync(order), name: "notify");
        }
        catch (NotifyException)
        {
            Console.WriteLine("notify failed");
        }

        // Several clauses: a type, a type with a filter, and a bare catch
        try
        {
            await ctx.StepAsync(async (_, _) => await SyncAsync(order), name: "sync");
        }
        catch (TimeoutException)
        {
            await ctx.StepAsync(async (_, _) => await RetrySyncAsync(order), name: "retry-sync");
        }
        catch (SyncException ex) when (ex.Code == 409)
        {
            Console.WriteLine("conflict");
        }
        catch
        {
            await ctx.StepAsync(async (_, _) => await FallbackAsync(order), name: "fallback");
        }

        // A finally block runs on both paths
        try
        {
            await ctx.StepAsync(async (_, _) => await AuditAsync(order), name: "audit");
        }
        catch (AuditException)
        {
            await ctx.StepAsync(async (_, _) => await FlagAsync(order), name: "flag");
        }
        finally
        {
            await ctx.StepAsync(async (_, _) => await CleanupAsync(order), name: "cleanup");
        }

        // A try in a loop: an empty catch that continues, then a catch with work that continues
        foreach (var item in order.Items)
        {
            try
            {
                await ctx.StepAsync(async (_, _) => await ProcessAsync(item), name: "process-item");
            }
            catch (ItemException)
            {
                continue;
            }

            try
            {
                await ctx.StepAsync(async (_, _) => await PriceAsync(item), name: "price-item");
            }
            catch (PriceException)
            {
                await ctx.StepAsync(async (_, _) => await QuarantineAsync(item), name: "quarantine-item");
                continue;
            }

            await ctx.StepAsync(async (_, _) => await RecordAsync(item), name: "record-item");
        }

        // A try in a branch
        if (order.Express)
        {
            try
            {
                await ctx.StepAsync(async (_, _) => await ExpressAsync(order), name: "express");
            }
            catch (CarrierException)
            {
                await ctx.StepAsync(async (_, _) => await StandardAsync(order), name: "standard");
            }
        }

        // A try in a child context
        await ctx.RunInChildContextAsync<string>(
            async (childCtx, _) =>
            {
                try
                {
                    await childCtx.StepAsync(async (_, _) => await ScanAsync(order), name: "scan");
                }
                catch (ScanException)
                {
                    await childCtx.StepAsync(async (_, _) => await RescanAsync(order), name: "rescan");
                }
                return "scanned";
            },
            name: "inspect");

        // A nested try
        try
        {
            try
            {
                await ctx.StepAsync(async (_, _) => await LabelAsync(order), name: "label");
            }
            catch (LabelException)
            {
                await ctx.StepAsync(async (_, _) => await RelabelAsync(order), name: "relabel");
            }
            await ctx.StepAsync(async (_, _) => await ManifestAsync(order), name: "manifest");
        }
        catch (ManifestException)
        {
            await ctx.StepAsync(async (_, _) => await CancelAsync(order), name: "cancel");
        }

        // A try with no durable work, and a catch with work
        try
        {
            order.Address = Address.Parse(order.RawAddress);
        }
        catch (FormatException)
        {
            await ctx.StepAsync(async (_, _) => await RepairAsync(order), name: "repair-address");
        }

        // A return at the end of the try block
        try
        {
            await ctx.StepAsync(async (_, _) => await CompleteAsync(order), name: "complete");
            return new OrderResult("done");
        }
        catch (CompleteException)
        {
            await ctx.StepAsync(async (_, _) => await EscalateAsync(order), name: "escalate");
        }

        return new OrderResult("escalated");
    }
}
