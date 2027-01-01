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
        await ctx.StepAsync(async (_, _) => await PageAsync(evt), name: "page-oncall");

        try
        {
            await ctx.StepAsync(async (_, _) => await AckAsync(evt), name: "await-ack");
            await ctx.StepAsync(async (_, _) => await ResolveAsync(evt), name: "resolve-incident");
            return new IncidentResult("resolved");
        }
        catch (StepException)
        {
            await ctx.StepAsync(async (_, _) => await EscalateAsync(evt), name: "escalate");
        }

        // A try with no durable work inside
        try
        {
            var payload = JsonSerializer.Deserialize<Payload>(evt.Body);
            evt.Parsed = payload;
        }
        catch (JsonException)
        {
            evt.Parsed = null;
        }

        await ctx.StepAsync(async (_, _) => await CloseAsync(evt), name: "close");
        return new IncidentResult("closed");
    }
}
