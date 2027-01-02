// Recording-only handler for DV-18: where the .NET SDK throws a failed operation's error after
// the function suspends and replays (https://github.com/aws/aws-lambda-dotnet/issues/2650).
// The input's Mode picks the case. Each case names its
// operations apart: the history can't tell two operations with the same name in different
// branches apart, so the overlay would match both to the first. Not part of ../examples.

using Amazon.Lambda.Core;
using Amazon.Lambda.DurableExecution;
using Amazon.Lambda.RuntimeSupport;
using Amazon.Lambda.Serialization.SystemTextJson;

namespace DotnetReplay;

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
        var caught = false;
        if (input.Mode == "invoke-outside")
        {
            // Started before the try, awaited inside it.
            var hold = ctx.InvokeAsync<Payload, Reply>("PaymentFunction", new Payload { Fail = true }, name: "hold-payment-outside");
            try { await hold; } catch (Exception) { caught = true; }
        }
        else if (input.Mode == "invoke-inside")
        {
            // Started and awaited inside the try.
            try
            {
                var hold = ctx.InvokeAsync<Payload, Reply>("PaymentFunction", new Payload { Fail = true }, name: "hold-payment-inside");
                await hold;
            }
            catch (Exception) { caught = true; }
        }
        else if (input.Mode == "step-outside")
        {
            // A step that fails, started before the try. The wait suspends the function, so the
            // step's failure is replayed on the next run before the try is reached.
            var charge = ctx.StepAsync<int>(async (_, _) => { await Task.CompletedTask; throw new InvalidOperationException("Card declined"); },
                name: "charge-card", config: new StepConfig { RetryStrategy = RetryStrategy.None });
            await ctx.WaitAsync(TimeSpan.FromSeconds(2), name: "settle");
            try { await charge; } catch (Exception) { caught = true; }
        }

        return await ctx.StepAsync(async (_, _) => { await Task.CompletedTask; return new Output { Caught = caught }; }, name: "record-outcome");
    }
}

public class Input
{
    [System.Text.Json.Serialization.JsonPropertyName("mode")]
    public string Mode { get; set; } = "invoke-outside";
}

public class Payload
{
    [System.Text.Json.Serialization.JsonPropertyName("fail")]
    public bool Fail { get; set; }
}

public class Reply
{
    [System.Text.Json.Serialization.JsonPropertyName("ok")]
    public bool Ok { get; set; }
}

public class Output
{
    public bool Caught { get; set; }
}
