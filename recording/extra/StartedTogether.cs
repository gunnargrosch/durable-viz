// Recording-only handler: operations started together and awaited one at a time, which
// none of the examples have. With Fail set, the started step fails. Not part of ../examples.

using Amazon.Lambda.Core;
using Amazon.Lambda.DurableExecution;
using Amazon.Lambda.RuntimeSupport;
using Amazon.Lambda.Serialization.SystemTextJson;

namespace StartedTogether;

public class Function
{
    public static async Task Main(string[] args)
    {
        var handler = new Function();
        var serializer = new DefaultLambdaJsonSerializer();
        using var handlerWrapper = HandlerWrapper.GetHandlerWrapper<DurableExecutionInvocationInput, DurableExecutionInvocationOutput>(handler.Handler, serializer);
        using var bootstrap = new LambdaBootstrap(handlerWrapper);
        await bootstrap.RunAsync();
    }

    public Task<DurableExecutionInvocationOutput> Handler(DurableExecutionInvocationInput input, ILambdaContext context)
        => DurableFunction.WrapAsync<Input, Output>(Workflow, input, context);

    private async Task<Output> Workflow(Input input, IDurableContext ctx)
    {
        // A step, a wait and a child context start one after another, before any of them is awaited.
        var charge = ctx.StepAsync(async (_, _) =>
        {
            await Task.CompletedTask;
            if (input.Fail) throw new InvalidOperationException("Card declined");
            return "charged";
        }, name: "charge-card", config: new StepConfig { RetryStrategy = RetryStrategy.None });
        var coolDown = ctx.WaitAsync(TimeSpan.FromSeconds(3), name: "cool-down");
        var inventory = ctx.RunInChildContextAsync<string>(
            async (child, _) => await child.StepAsync(async (_, _) => { await Task.CompletedTask; return "reserved"; }, name: "reserve-items"),
            name: "inventory");

        await coolDown;
        var reserved = await inventory;
        var charged = await charge;

        return await ctx.StepAsync(async (_, _) => { await Task.CompletedTask; return new Output { Result = $"{charged} {reserved}" }; }, name: "ship");
    }
}

public class Input
{
    [System.Text.Json.Serialization.JsonPropertyName("fail")]
    public bool Fail { get; set; }
}

public class Output
{
    public string Result { get; set; } = "";
}
