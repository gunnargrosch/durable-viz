using Amazon.Lambda.DurableExecution;

// DV-33 and DV-8: the .NET SDK takes `string? name` after the function, duration or items,
// so an operation called without it has no name. Handwritten in the shape of a community sample.
public class UnnamedOperations
{
    [DurableExecution]
    public async Task<string> Handler(Input input, IDurableContext context)
    {
        var prepared = await context.StepAsync(async (step, ct) => 1, "prepare");
        await context.StepAsync(WorkStep);
        await context.WaitAsync(delay);
        await context.WaitAsync(TimeSpan.FromSeconds(5), "pause");
        var results = await context.MapAsync(workItems, Process);
        await context.ParallelAsync(branches);
        await context.InvokeAsync<In, Out>("fn-arn", payload, "call-it");
        await context.InvokeAsync<In, Out>("fn-arn", payload);
        var approval = await context.CreateCallbackAsync<string>("approval");
        var unnamed = await context.CreateCallbackAsync<string>();
        var answer = await context.WaitForCallbackAsync<string>(Submit);
        var child = await context.RunInChildContextAsync(Child);
        var enriched = await context.StepAsync(async (step, ct) => 2, name: $"enrich-{input.Id}");
        var tagged = await context.StepAsync(async (step, ct) => 3, "tag-" + input.Id);
        var literal = await context.StepAsync(async (step, ct) => 4, name: $"{{literal}}-{input.Id:N2}");
        return "ok";
    }
}
