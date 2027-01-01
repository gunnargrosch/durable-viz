package com.example.orders;

import java.util.Map;

import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableFuture;
import software.amazon.lambda.durable.DurableHandler;

/**
 * Recording-only handler: DurableFuture.allOf and anyOf with a member that fails, which
 * none of the examples have. allOf and anyOf record nothing of their own, so the diagram
 * takes their status from their members. Not part of ../examples.
 */
public class CombinatorFailures extends DurableHandler<Map<String, Object>, String> {
    @Override
    public String handleRequest(Map<String, Object> input, DurableContext ctx) {
        // anyOf: the first to finish wins, here the one that succeeds right away.
        var fast = ctx.stepAsync("quick-check", String.class, step -> "ok");
        var slow = ctx.invokeAsync("slow-check", "ShippingFunction", Map.of("fail", true), Map.class);
        DurableFuture.anyOf(fast, slow);

        // allOf: one member fails, so allOf throws. The handler carries on.
        var stock = ctx.invokeAsync("reserve-stock", "InventoryFunction", Map.of(), Map.class);
        var hold = ctx.invokeAsync("hold-payment", "PaymentFunction", Map.of("fail", true), Map.class);
        boolean failed = false;
        try {
            DurableFuture.allOf(stock, hold);
        } catch (RuntimeException e) {
            failed = true;
        }
        final boolean allFailed = failed;
        return ctx.step("record-outcome", String.class, step -> allFailed ? "all failed" : "all ok");
    }
}
