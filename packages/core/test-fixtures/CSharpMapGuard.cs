using Amazon.Lambda.DurableExecution;

// DV-40: a map whose item function has a guard but no durable operation.
public class MapGuard
{
    [DurableExecution]
    public async Task<string> Handler(List<string> items, IDurableContext context)
    {
        await context.MapAsync(items, async (child, item, index, all, ct) =>
        {
            if (item == "fail") throw new InvalidOperationException("item failed");
            return item;
        }, name: "check");
        return "ok";
    }
}
