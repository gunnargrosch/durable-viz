using Amazon.Lambda.Core;
using Amazon.Lambda.DurableExecution;

namespace Incident;

public class Function
{
    public Task<DurableExecutionInvocationOutput> Handler(
        DurableExecutionInvocationInput input, ILambdaContext context)
        => DurableFunction.WrapAsync<IncidentEvent, IncidentResult>(Workflow, input, context);

    private async Task<IncidentResult> Workflow(IncidentEvent evt, IDurableContext ctx)
    {
        async Task CompensateAsync()
        {
            await ctx.StepAsync(async (_, _) => await ReleaseAsync(evt), name: "release-inventory");
        }

        try
        {
            await ctx.StepAsync(async (_, _) => await ReserveAsync(evt), name: "reserve");
            await ctx.StepAsync(async (_, _) => await ChargeAsync(evt), name: "charge");
        }
        catch (Exception)
        {
            await CompensateAsync();
            return new IncidentResult("failed");
        }

        await ctx.StepAsync(async (_, _) => await ShipAsync(evt), name: "ship");
        return new IncidentResult("ok");
    }
}
