package com.example.orders;

import java.time.Duration;
import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableHandler;
import software.amazon.lambda.durable.config.StepConfig;
import software.amazon.lambda.durable.config.WaitForCallbackConfig;
import software.amazon.lambda.durable.retry.JitterStrategy;
import software.amazon.lambda.durable.retry.RetryDecision;
import software.amazon.lambda.durable.retry.RetryStrategies;
import software.amazon.lambda.durable.retry.RetryStrategy;

public class JavaPauses extends DurableHandler<String, String> {
    private static final RetryStrategy PAUSING = RetryStrategies.fixedDelay(5, Duration.ofSeconds(10), 2);

    @Override
    public String handleRequest(String input, DurableContext ctx) {
        // A decision that pauses after the third failed attempt
        ctx.step("decision", String.class, s -> input,
            StepConfig.builder()
                .retryStrategy((error, attempt) -> attempt >= 10
                    ? RetryDecision.fail()
                    : RetryDecision.retry(Duration.ofSeconds(5), attempt >= 3))
                .build());
        // A helper with a pauseEvery argument
        ctx.step("every", String.class, s -> input,
            StepConfig.builder()
                .retryStrategy(RetryStrategies.exponentialBackoff(20, Duration.ofSeconds(30), Duration.ofSeconds(300), 2.0, JitterStrategy.HALF, 5))
                .build());
        // A strategy in a constant
        ctx.step("constant", String.class, s -> input, StepConfig.builder().retryStrategy(PAUSING).build());
        // The same helpers, without a pause
        ctx.step("plain-helper", String.class, s -> input,
            StepConfig.builder().retryStrategy(RetryStrategies.exponentialBackoff(5, Duration.ofSeconds(1), Duration.ofSeconds(30), 2.0, JitterStrategy.HALF)).build());
        ctx.step("zero", String.class, s -> input,
            StepConfig.builder().retryStrategy(RetryStrategies.fixedDelay(3, Duration.ofSeconds(1), 0)).build());
        ctx.step("never", String.class, s -> input,
            StepConfig.builder().retryStrategy((error, attempt) -> RetryDecision.retry(Duration.ofSeconds(1), false)).build());
        ctx.step("one-argument", String.class, s -> input,
            StepConfig.builder().retryStrategy((error, attempt) -> RetryDecision.retry(Duration.ofSeconds(1))).build());
        ctx.step("preset", String.class, s -> input,
            StepConfig.builder().retryStrategy(RetryStrategies.Presets.NO_RETRY).build());
        ctx.step("no-config", String.class, s -> input);
        // Only the submitter step of a callback pauses, through its step config
        ctx.waitForCallback("approval", String.class, (callbackId, c) -> notify(callbackId),
            WaitForCallbackConfig.builder()
                .stepConfig(StepConfig.builder().retryStrategy(PAUSING).build())
                .build());
        ctx.waitForCallback("plain-approval", String.class, (callbackId, c) -> notify(callbackId));
        return input;
    }
}
