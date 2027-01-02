package com.example.orders;

import java.util.Map;

import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableHandler;
import software.amazon.lambda.durable.config.StepConfig;
import software.amazon.lambda.durable.retry.RetryStrategies;

/**
 * Recording-only handler: try/catch around durable steps, which none of the examples
 * have. The input's "mode" picks the path. Not part of ../examples.
 */
public class TryBlocks extends DurableHandler<Map<String, Object>, String> {
    @Override
    public String handleRequest(Map<String, Object> input, DurableContext ctx) {
        // "fail-second": the second step in the block fails. "rethrow": the notification fails.
        final String mode = String.valueOf(input.getOrDefault("mode", "ok"));
        var noRetry = StepConfig.builder().retryStrategy(RetryStrategies.Presets.NO_RETRY).build();

        // The second step fails, and the typed clause compensates. The step doesn't retry.
        try {
            ctx.step("reserve-stock", String.class, step -> "reserved");
            ctx.step("charge-card", String.class, step -> {
                if (mode.equals("fail-second")) throw new IllegalStateException("Card declined");
                return "charged";
            }, noRetry);
        } catch (IllegalStateException e) {
            ctx.step("release-stock", String.class, step -> "released");
        } catch (Exception e) {
            ctx.step("cancel-order", String.class, step -> "cancelled");
        }

        ctx.step("record-order", String.class, step -> "recorded");

        // The catch has no durable work and rethrows, so a failure here ends the run.
        try {
            ctx.step("notify-customer", String.class, step -> {
                if (mode.equals("rethrow")) throw new IllegalStateException("Mail service down");
                return "notified";
            }, noRetry);
        } catch (IllegalStateException e) {
            throw e;
        }

        return ctx.step("finish", String.class, step -> "done");
    }
}
