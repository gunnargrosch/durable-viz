package com.example.orders;

import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableFuture;
import software.amazon.lambda.durable.DurableHandler;

// DV-3: a guard between two starts, so the start after it may not run.
public class JavaStartedGuard extends DurableHandler<Order, String> {
    @Override
    protected String handleRequest(Order order, DurableContext ctx) {
        DurableFuture<String> audit = ctx.stepAsync("audit", String.class, s -> "a");
        if (order.skip()) {
            return "skipped";
        }
        DurableFuture<String> charge = ctx.stepAsync("charge", String.class, s -> "c");
        DurableFuture<String> reserve = ctx.stepAsync("reserve", String.class, s -> "r");
        audit.get();
        charge.get();
        reserve.get();
        return "ok";
    }
}
