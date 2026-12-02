using Amazon.Lambda.Core;
using Amazon.Lambda.DurableExecution;

namespace OrderRouting;

public class Function
{
    public Task<DurableExecutionInvocationOutput> Handler(
        DurableExecutionInvocationInput input, ILambdaContext context)
        => DurableFunction.WrapAsync<Order, OrderResult>(Workflow, input, context);

    private async Task<OrderResult> Workflow(Order order, IDurableContext ctx)
    {
        var loaded = await ctx.StepAsync(async (_, _) => order, name: "load");

        try
        {
            await ctx.StepAsync(async (_, _) => true, name: "charge");
        }
        catch (PaymentException)
        {
            await ctx.StepAsync(async (_, _) => true, name: "refund");
            return new OrderResult("failed", 0);
        }

        if (order.Vip)
        {
            await ctx.StepAsync(async (_, _) => true, name: "vip-perk");
        }
        else if (order.Total > 100)
        {
            await ctx.StepAsync(async (_, _) => true, name: "discount");
            try
            {
                await ctx.StepAsync(async (_, _) => true, name: "notify");
            }
            catch (NotifyException)
            {
                await ctx.StepAsync(async (_, _) => true, name: "log-failure");
            }
            catch (QueueException queueError) when (queueError.Code == 5)
            {
                await ctx.StepAsync(async (_, _) => true, name: "log-other");
            }
        }
        else
        {
            await ctx.StepAsync(async (_, _) => true, name: "standard");
        }

        if (order.Items.Count == 0)
        {
            Console.WriteLine("empty order");
        }
        else
        {
            await ctx.StepAsync(async (_, _) => true, name: "pack");
        }

        var done = await ctx.StepAsync(async (_, _) => 1, name: "finish");

        return new OrderResult(
            "ok",
            done
        );
    }
}

public record Order(bool Vip, decimal Total, List<string> Items);
public record OrderResult(string Status, int Count);
