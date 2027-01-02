// Recording-only handler: Task.WhenAll and Task.WhenAny over durable operations, and a
// WhenAll with a member that fails, which none of the examples have. Not part of ../examples.

using Amazon.Lambda.Core;
using Amazon.Lambda.DurableExecution;
using Amazon.Lambda.RuntimeSupport;
using Amazon.Lambda.Serialization.SystemTextJson;

namespace Combinators;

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
        // WhenAll over operations written in the call.
        await Task.WhenAll(
            ctx.StepAsync(async (_, _) => { await Task.CompletedTask; return 1; }, name: "check-address"),
            ctx.InvokeAsync<Payload, Reply>("InventoryFunction", new Payload(), name: "check-inventory"));

        // WhenAny over operations started earlier.
        var quoteA = ctx.StepAsync(async (_, _) => { await Task.CompletedTask; return 12; }, name: "quote-carrier-a");
        var quoteB = ctx.StepAsync(async (_, _) => { await Task.CompletedTask; return 14; }, name: "quote-carrier-b");
        await Task.WhenAny(quoteA, quoteB);
        await Task.WhenAll(quoteA, quoteB);

        // WhenAll with a member that fails. The handler carries on.
        var stock = ctx.InvokeAsync<Payload, Reply>("InventoryFunction", new Payload(), name: "reserve-stock");
        var hold = ctx.InvokeAsync<Payload, Reply>("PaymentFunction", new Payload { Fail = true }, name: "hold-payment");
        var failed = false;
        try
        {
            await Task.WhenAll(stock, hold);
        }
        catch (Exception)
        {
            failed = true;
        }

        return await ctx.StepAsync(async (_, _) => { await Task.CompletedTask; return new Output { AllFailed = failed }; }, name: "record-outcome");
    }
}

public class Input { }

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
    public bool AllFailed { get; set; }
}
