import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableHandler;
import software.amazon.lambda.durable.StepConfig;
import software.amazon.lambda.durable.retry.RetryStrategies;

import java.util.Map;

public class JavaStepRetryStrategy extends DurableHandler<Map<String, Object>, String> {
    @Override
    public String handleRequest(Map<String, Object> input, DurableContext ctx) {
        var noRetry = StepConfig.builder().retryStrategy(RetryStrategies.Presets.NO_RETRY).build();

        ctx.step("inline", String.class, step -> "a",
                StepConfig.builder().retryStrategy(RetryStrategies.Presets.DEFAULT).build());
        ctx.step("by-variable", String.class, step -> "b", noRetry);
        ctx.step("none", String.class, step -> "c");
        return "done";
    }
}
