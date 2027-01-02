package com.example.orders;

import software.amazon.lambda.durable.DurableConfig;
import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableHandler;
import software.amazon.lambda.durable.config.StepSemantics;
import software.amazon.lambda.durable.retry.RetryStrategies;

/** Two handlers in one file: the first is drawn, with its own config. */
public class JavaTwoConfigs extends DurableHandler<String, String> {
    @Override
    protected DurableConfig createConfiguration() {
        return DurableConfig.builder()
                .withDefaultStepSemantics(StepSemantics.AT_MOST_ONCE)
                .build();
    }

    @Override
    public String handleRequest(String input, DurableContext ctx) {
        ctx.step("first-step", String.class, s -> input);
        return input;
    }

    public static class Second extends DurableHandler<String, String> {
        @Override
        protected DurableConfig createConfiguration() {
            return DurableConfig.builder()
                    .withDefaultStepSemantics(StepSemantics.AT_LEAST_ONCE_ASYNC)
                    .withDefaultRetryStrategy(RetryStrategies.Presets.NO_RETRY)
                    .build();
        }

        @Override
        public String handleRequest(String input, DurableContext ctx) {
            ctx.step("second-step", String.class, s -> input);
            return input;
        }
    }
}
