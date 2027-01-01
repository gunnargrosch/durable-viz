using Amazon.Lambda.Annotations;
using Amazon.Lambda.DurableExecution;
public class W
{
    [LambdaFunction][DurableExecution]
    public async Task<string> Run(string input, IDurableContext ctx)
    {
        await ctx.ParallelAsync("p", new List<Func<IDurableContext, Task<int>>>(), new ParallelConfig { NestingType = NestingType.Flat, MaxConcurrency = 2 });
        await ctx.ParallelAsync("q", new List<Func<IDurableContext, Task<int>>>(), config: new ParallelConfig { NestingType = NestingType.Flat });
        return "ok";
    }
}
