package com.example.orders;

import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableHandler;
import software.amazon.lambda.durable.config.StepConfig;
import software.amazon.lambda.durable.config.StepSemantics;

public class JavaStepSemantics extends DurableHandler<String, String> {
    @Override
    public String handleRequest(String input, DurableContext ctx) {
        ctx.step("most-old", String.class, s -> input,
            StepConfig.builder().semanticsPerRetry(StepSemantics.AT_MOST_ONCE_PER_RETRY).build());
        ctx.step("most-new", String.class, s -> input,
            StepConfig.builder().semanticsPerRetry(StepSemantics.AT_MOST_ONCE).build());
        ctx.step("async", String.class, s -> input,
            StepConfig.builder().semanticsPerRetry(StepSemantics.AT_LEAST_ONCE_ASYNC).build());
        ctx.step("least", String.class, s -> input,
            StepConfig.builder().semanticsPerRetry(StepSemantics.AT_LEAST_ONCE).build());
        return input;
    }
}
