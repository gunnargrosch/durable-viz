using Amazon.Lambda.Core;
using Amazon.Lambda.DurableExecution;
namespace GenericBranches;

// DV-72: branches written as expressions, calling a method with a generic argument list.
public class Function
{
    public Task<DurableExecutionInvocationOutput> Handler(DurableExecutionInvocationInput input, ILambdaContext context) => DurableFunction.WrapAsync<object, object>(Workflow, input, context);
    private async Task<object> Workflow(object order, IDurableContext ctx)
    {
        var a = await ctx.ParallelAsync(new[] {
            new DurableBranch<object>("step-expression", async (c, _) => await c.StepAsync(async (_, _) => 1, name: "s1")),
            new DurableBranch<object>("invoke-expression", async (c, _) => await c.InvokeAsync<object, object>("F", new { a = 1 }, name: "i2")),
            new DurableBranch<object>("invoke-block", async (c, _) => { return await c.InvokeAsync<object, object>("F", new { a = 1 }, name: "i3"); }),
            new DurableBranch<object>("invoke-plain", async (c, _) => await c.InvokeAsync<object, object>("F", 1, name: "i4")),
        }, name: "p");
        return a;
    }
}
