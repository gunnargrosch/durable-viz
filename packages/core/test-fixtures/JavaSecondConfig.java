package com.example.orders;

import software.amazon.lambda.durable.DurableConfig;
import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableHandler;
import software.amazon.lambda.durable.config.StepSemantics;

/** The handler has no config of its own: another class's config is not its defaults. */
public class JavaSecondConfig {
    public static class Quiet extends DurableHandler<String, String> {
        @Override
        public String handleRequest(String input, DurableContext ctx) {
            ctx.step("quiet-step", String.class, s -> input);
            return input;
        }
    }

    public static class Configured extends DurableHandler<String, String> {
        @Override
        protected DurableConfig createConfiguration() {
            return DurableConfig.builder()
                    .withDefaultStepSemantics(StepSemantics.AT_MOST_ONCE)
                    .build();
        }

        @Override
        public String handleRequest(String input, DurableContext ctx) {
            ctx.step("configured-step", String.class, s -> input);
            return input;
        }
    }
}
