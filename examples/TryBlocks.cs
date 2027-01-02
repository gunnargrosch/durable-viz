// Try/catch around durable steps. Each catch clause is drawn as an error edge from the try
// block. The input's Mode picks the path.

using Amazon.Lambda.Core;
using Amazon.Lambda.DurableExecution;
using Amazon.Lambda.RuntimeSupport;
using Amazon.Lambda.Serialization.SystemTextJson;

namespace TryBlocks;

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
        // The second step fails, and the typed clause compensates. The step doesn't retry.
        try
        {
            await ctx.StepAsync(async (_, _) => { await Task.CompletedTask; return "reserved"; }, name: "reserve-stock");
            await ctx.StepAsync(async (_, _) =>
            {
                await Task.CompletedTask;
                if (input.Mode == "fail-second") throw new InvalidOperationException("Card declined");
                return "charged";
            }, name: "charge-card", config: new StepConfig { RetryStrategy = RetryStrategy.None });
        }
        catch (StepException)
        {
            await ctx.StepAsync(async (_, _) => { await Task.CompletedTask; return "released"; }, name: "release-stock");
        }
        catch (Exception)
        {
            await ctx.StepAsync(async (_, _) => { await Task.CompletedTask; return "cancelled"; }, name: "cancel-order");
        }

        await ctx.StepAsync(async (_, _) => { await Task.CompletedTask; return "recorded"; }, name: "record-order");

        // The catch has no durable work and rethrows, so a failure here ends the run.
        try
        {
            await ctx.StepAsync(async (_, _) =>
            {
                await Task.CompletedTask;
                if (input.Mode == "rethrow") throw new InvalidOperationException("Mail service down");
                return "notified";
            }, name: "notify-customer", config: new StepConfig { RetryStrategy = RetryStrategy.None });
        }
        catch (StepException)
        {
            throw;
        }

        return await ctx.StepAsync(async (_, _) => { await Task.CompletedTask; return new Output { Done = true }; }, name: "finish");
    }
}

public class Input
{
    [System.Text.Json.Serialization.JsonPropertyName("mode")]
    public string Mode { get; set; } = "ok";
}

public class Output
{
    public bool Done { get; set; }
}
