package com.example.orders;

import java.time.Duration;
import software.amazon.lambda.durable.DurableConfig;
import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableHandler;
import software.amazon.lambda.durable.config.StepConfig;
import software.amazon.lambda.durable.config.StepSemantics;
import software.amazon.lambda.durable.retry.RetryDecision;
import software.amazon.lambda.durable.retry.RetryStrategies;

public class JavaDefaultSemantics extends DurableHandler<String, String> {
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
        ctx.step("explicit-least", String.class, s -> input,
            StepConfig.builder().semanticsPerRetry(StepSemantics.AT_LEAST_ONCE).build());
        ctx.step("explicit-async", String.class, s -> input,
            StepConfig.builder().semanticsPerRetry(StepSemantics.AT_LEAST_ONCE_ASYNC).build());
        ctx.runInChildContext("child", String.class, c -> c.step("nested", String.class, s -> input));
        return input;
    }
}
