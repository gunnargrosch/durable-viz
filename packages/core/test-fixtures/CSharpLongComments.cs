using Amazon.Lambda.Core;
using Amazon.Lambda.DurableExecution;

namespace Example;

/// <summary>
/// a long line of prose in a doc comment, the kind that explains replay behavior at length a long line of prose in a doc comment, the kind that explains replay behavior at length a long line of prose in a doc comment, the kind that explains replay behavior at length a long line of prose in a doc comment, the kind that explains replay behavior at length a long line of prose in a doc comment, the kind that explains replay behavior at length a long line of prose in a doc comment, the kind that explains replay behavior at length a long line of prose in a doc comment, the kind that explains replay behavior at length a long line of prose in a doc comment, the kind that explains replay behavior at length
/// <list type="number">
///   <item>a long line of prose in a doc comment, the kind that explains replay behavior at length a long line of prose in a doc comment, the kind that explains replay behavior at length a long line of prose in a doc comment, the kind that explains replay behavior at length a long line of prose in a doc comment, the kind that explains replay behavior at length a long line of prose in a doc comment, the kind that explains replay behavior at length a long line of prose in a doc comment, the kind that explains replay behavior at length a long line of prose in a doc comment, the kind that explains replay behavior at length a long line of prose in a doc comment, the kind that explains replay behavior at length</item>
/// </list>
/// </summary>
public class Function
{
    // a long line of prose in a doc comment, the kind that explains replay behavior at length a long line of prose in a doc comment, the kind that explains replay behavior at length a long line of prose in a doc comment, the kind that explains replay behavior at length a long line of prose in a doc comment, the kind that explains replay behavior at length a long line of prose in a doc comment, the kind that explains replay behavior at length a long line of prose in a doc comment, the kind that explains replay behavior at length a long line of prose in a doc comment, the kind that explains replay behavior at length a long line of prose in a doc comment, the kind that explains replay behavior at length
    public Task<DurableExecutionInvocationOutput> Handler(
        DurableExecutionInvocationInput input, ILambdaContext context)
        => DurableFunction.WrapAsync<TestEvent, TestResult>(Workflow, input, context);

    /* a long line of prose in a doc comment, the kind that explains replay behavior at length a long line of prose in a doc comment, the kind that explains replay behavior at length a long line of prose in a doc comment, the kind that explains replay behavior at length a long line of prose in a doc comment, the kind that explains replay behavior at length a long line of prose in a doc comment, the kind that explains replay behavior at length a long line of prose in a doc comment, the kind that explains replay behavior at length a long line of prose in a doc comment, the kind that explains replay behavior at length a long line of prose in a doc comment, the kind that explains replay behavior at length */
    private static async Task<TestResult> Workflow(TestEvent input, IDurableContext context)
    {
        await context.StepAsync(async (_, _) => 1, name: "first");
        await context.WaitAsync(TimeSpan.FromSeconds(2), name: "pause");
        return new TestResult();
    }
}

public class TestEvent { }
public class TestResult { }
