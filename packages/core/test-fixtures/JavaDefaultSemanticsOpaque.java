package com.example.orders;

import software.amazon.lambda.durable.DurableConfig;
import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableHandler;
import software.amazon.lambda.durable.config.StepConfig;
import software.amazon.lambda.durable.config.StepSemantics;
import software.amazon.lambda.durable.retry.RetryStrategies;

public class JavaDefaultSemanticsOpaque extends DurableHandler<String, String> {
    private static final StepConfig SHARED = StepConfig.builder().semanticsPerRetry(StepSemantics.AT_LEAST_ONCE).build();

    @Override
    protected DurableConfig createConfiguration() {
        return DurableConfig.builder()
                .withDefaultStepSemantics(StepSemantics.AT_MOST_ONCE)
                .withDefaultRetryStrategy(RetryStrategies.Presets.NO_RETRY)
                .build();
    }

    @Override
    public String handleRequest(String input, DurableContext ctx) {
        ctx.step("inherits", String.class, s -> input);
        ctx.step("own-retry", String.class, s -> input,
            StepConfig.builder().retryStrategy(RetryStrategies.Presets.DEFAULT).build());
        ctx.step("config-variable", String.class, s -> input, SHARED);
        return input;
    }
}
