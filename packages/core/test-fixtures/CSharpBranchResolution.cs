using Amazon.Lambda.Core;
using Amazon.Lambda.DurableExecution;

namespace ShipmentRouting;

public class Function
{
    public Task<DurableExecutionInvocationOutput> Handler(
        DurableExecutionInvocationInput input, ILambdaContext context)
        => DurableFunction.WrapAsync<Shipment, ShipmentResult>(Workflow, input, context);

    private async Task<bool> CustomsBranch(IDurableContext branchCtx)
    {
        await branchCtx.StepAsync(async (_, _) => true, name: "load-tariffs");
        return await branchCtx.StepAsync(async (_, _) => true, name: "check-customs");
    }

    private Task<bool> AuditBranch(IDurableContext branchCtx)
    {
        return Task.FromResult(true);
    }

    private async Task<ShipmentResult> Workflow(Shipment shipment, IDurableContext ctx)
    {
        var plan = await ctx.StepAsync(async (_, _) => shipment, name: "plan");

        // Branches: [customs, (carrier] ) {
        var checks = await ctx.ParallelAsync(
            new[]
            {
                // keep this ( unbalanced and [ bracketed
                new DurableBranch<bool>("customs", CustomsBranch),
                new DurableBranch<bool>("carrier", async (c, _) =>
                {
                    await c.StepAsync(async (_, _) => true, name: "quote-carrier"); // quote [fast]
                    return await c.StepAsync(async (_, _) => true, name: "book-carrier");
                }),
                new DurableBranch<bool>("audit", AuditBranch),
            },
            name: "run-checks");

        var labels = await ctx.MapAsync<string, string>(
            shipment.Parcels,
            async (parcelCtx, parcel, index, all, _) =>
            {
                return await parcelCtx.StepAsync(async (_, _) => parcel, name: "print-label");
            },
            name: "label-parcels");

        await ctx.StepAsync(async (_, _) => true, name: "dispatch");

        return new ShipmentResult(
            "done",
            labels.GetResults().Count
        );
    }
}

public record Shipment(string[] Parcels);
public record ShipmentResult(string Status, int Labels);
