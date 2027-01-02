package com.example.orders;

import java.time.Duration;
import software.amazon.lambda.durable.DurableConfig;
import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableHandler;
import software.amazon.lambda.durable.config.StepConfig;
import software.amazon.lambda.durable.retry.RetryStrategies;

public class JavaPausingDefault extends DurableHandler<String, String> {
    @Override
    protected DurableConfig createConfiguration() {
        return DurableConfig.builder()
                .withDefaultRetryStrategy(RetryStrategies.fixedDelay(10, Duration.ofSeconds(30), 3))
                .build();
    }

    @Override
    public String handleRequest(String input, DurableContext ctx) {
        ctx.step("inherits", String.class, s -> input);
        ctx.step("own-strategy", String.class, s -> input,
            StepConfig.builder().retryStrategy(RetryStrategies.Presets.NO_RETRY).build());
        ctx.runInChildContext("child", String.class, c -> c.step("nested", String.class, s -> input));
        return input;
    }
}
