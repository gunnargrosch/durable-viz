/**
 * Test fixture for CompletionConfig initializers, RetryStrategy, step semantics and MapConfig.ItemNamer.
 */

using Amazon.Lambda.Core;
using Amazon.Lambda.DurableExecution;
using Amazon.Lambda.RuntimeSupport;
using Amazon.Lambda.Serialization.SystemTextJson;

namespace TestFunction;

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

    public Task<DurableExecutionInvocationOutput> Handler(
        DurableExecutionInvocationInput input, ILambdaContext context)
        => DurableFunction.WrapAsync<TestEvent, TestResult>(Workflow, input, context);

    private async Task<TestResult> Workflow(TestEvent input, IDurableContext ctx)
    {
        await ctx.StepAsync(
            async (_, _) => { await Task.CompletedTask; return "a"; },
            name: "no-retry",
            config: new StepConfig { RetryStrategy = RetryStrategy.None });

        await ctx.StepAsync(
            async (_, _) => { await Task.CompletedTask; return "b"; },
            name: "exponential-retry",
            config: new StepConfig
            {
                Semantics = StepSemantics.AtLeastOncePerRetry,
                RetryStrategy = RetryStrategy.Exponential(
                    maxAttempts: 5,
                    initialDelay: TimeSpan.FromSeconds(2),
                    jitter: JitterStrategy.None)
            });

        await ctx.StepAsync(
            async (_, _) => { await Task.CompletedTask; return "c"; },
            name: "custom-retry",
            config: new StepConfig
            {
                Semantics = StepSemantics.AtMostOncePerRetry,
                RetryStrategy = new CountingRetryStrategy()
            });

        await ctx.StepAsync(
            async (_, _) => { await Task.CompletedTask; return "d"; },
            name: "delegate-retry",
            config: new StepConfig
            {
                RetryStrategy = RetryStrategy.FromDelegate((ex, attempt) =>
                    attempt < 3 ? RetryDecision.RetryAfter(TimeSpan.FromSeconds(attempt)) : RetryDecision.DoNotRetry())
            });

        await ctx.StepAsync(
            async (_, _) => { await Task.CompletedTask; return "e"; },
            name: "plain-step");

        await ctx.WaitForCallbackAsync<string>(
            async (callbackId, _) => { await Task.CompletedTask; },
            name: "approval",
            config: new WaitForCallbackConfig { RetryStrategy = RetryStrategy.None });

        await ctx.ParallelAsync(
            new Func<IDurableContext, Task<string>>[]
            {
                async c => await c.StepAsync(async (_, _) => { await Task.CompletedTask; return "x"; }, name: "left"),
                async c => await c.StepAsync(async (_, _) => { await Task.CompletedTask; return "y"; }, name: "right"),
            },
            name: "all-thresholds",
            config: new ParallelConfig
            {
                CompletionConfig = new CompletionConfig
                {
                    MinSuccessful = 1,
                    ToleratedFailureCount = 2,
                    ToleratedFailurePercentage = 0.5
                }
            });

        await ctx.MapAsync<string, int>(
            new[] { "a", "b", "c" },
            async (childCtx, item, idx, items, _) =>
            {
                await childCtx.StepAsync(async (_, _) => { await Task.CompletedTask; return item; }, name: "process-item");
                return idx;
            },
            name: "named-items",
            config: new MapConfig
            {
                MaxConcurrency = 2,
                ItemNamer = (item, index) => $"item-{index}",
                CompletionConfig = new CompletionConfig() { MinSuccessful = 2 }
            });

        await ctx.MapAsync<string, int>(
            new[] { "a", "b" },
            async (childCtx, item, idx, items, _) =>
            {
                await Task.CompletedTask;
                return idx;
            },
            name: "factory-completion",
            config: new MapConfig { CompletionConfig = CompletionConfig.FirstSuccessful() });

        return new TestResult { Data = "done" };
    }
}

public class TestEvent { public string? Id { get; set; } }
public class TestResult { public string? Data { get; set; } }
