package com.example.orders;

import java.time.Duration;
import java.util.Map;

import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableFuture;
import software.amazon.lambda.durable.DurableHandler;
import software.amazon.lambda.durable.config.StepConfig;
import software.amazon.lambda.durable.retry.RetryStrategies;

/**
 * Recording-only handler: operations started together and awaited one at a time, which
 * none of the examples have. With "fail" set, the started step fails. Not part of ../examples.
 */
public class StartedTogether extends DurableHandler<Map<String, Object>, String> {
    @Override
    public String handleRequest(Map<String, Object> input, DurableContext ctx) {
        final boolean fail = Boolean.TRUE.equals(input.get("fail"));
        var noRetry = StepConfig.builder().retryStrategy(RetryStrategies.Presets.NO_RETRY).build();

        // A step, a wait and a child context start one after another, before any of them is awaited.
        DurableFuture<String> charge = ctx.stepAsync("charge-card", String.class, step -> {
            if (fail) throw new IllegalStateException("Card declined");
            return "charged";
        }, noRetry);
        DurableFuture<Void> coolDown = ctx.waitAsync("cool-down", Duration.ofSeconds(3));
        DurableFuture<String> inventory = ctx.runInChildContextAsync("inventory", String.class,
                child -> child.step("reserve-items", String.class, step -> "reserved"));

        coolDown.get();
        String reserved = inventory.get();
        String charged = charge.get();

        return ctx.step("ship", String.class, step -> charged + " " + reserved);
    }
}
