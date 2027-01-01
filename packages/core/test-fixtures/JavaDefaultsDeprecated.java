package com.example.orders;

import software.amazon.lambda.durable.DurableConfig;
import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableHandler;
import software.amazon.lambda.durable.config.StepConfig;
import software.amazon.lambda.durable.config.StepSemantics;
import software.amazon.lambda.durable.retry.RetryStrategies;

public class JavaDefaultsDeprecated extends DurableHandler<String, String> {
    @Override
    protected DurableConfig createConfiguration() {
        return DurableConfig.builder()
                .withDefaultStepSemantics(StepSemantics.AT_MOST_ONCE_PER_RETRY)
                .withDefaultRetryStrategy((error, attempt) -> RetryStrategies.Presets.DEFAULT.makeRetryDecision(error, attempt))
                .build();
    }

    @Override
    public String handleRequest(String input, DurableContext ctx) {
        ctx.step("inherits", String.class, s -> input);
        ctx.step("explicit-old", String.class, s -> input,
            StepConfig.builder().semanticsPerRetry(StepSemantics.AT_LEAST_ONCE_PER_RETRY).build());
        return input;
    }
}
