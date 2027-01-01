package com.example.orders;

import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableHandler;
import software.amazon.lambda.durable.config.StepConfig;
import software.amazon.lambda.durable.config.StepSemantics;

public class JavaStepSemanticsDeprecated extends DurableHandler<String, String> {
    @Override
    public String handleRequest(String input, DurableContext ctx) {
        ctx.step("least-old", String.class, s -> input,
            StepConfig.builder().semanticsPerRetry(StepSemantics.AT_LEAST_ONCE_PER_RETRY).build());
        return input;
    }
}
