package com.example.orders;

import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableHandler;

// DV-60: a finally block is drawn once, and a return or throw in the try block or a catch goes through it.
public class JavaFinallyPaths extends DurableHandler<Order, String> {
    @Override
    protected String handleRequest(Order order, DurableContext ctx) {
        // A return in the try block, a catch that returns, a catch that carries on
        try {
            ctx.step("reserve", String.class, s -> "r");
            if (order.isDuplicate()) {
                return "duplicate";
            }
            ctx.step("charge", String.class, s -> "c");
        } catch (IllegalStateException e) {
            ctx.step("refund", String.class, s -> "f");
            return "failed";
        } catch (IllegalArgumentException e) {
            ctx.step("reject", String.class, s -> "x");
        } finally {
            ctx.step("cleanup", String.class, s -> "u");
        }
        // A try with only a finally, and a throw before its end
        try {
            ctx.step("lock", String.class, s -> "l");
            if (order.isBroken()) {
                throw new IllegalStateException("broken");
            }
            ctx.step("work", String.class, s -> "w");
        } finally {
            ctx.step("unlock", String.class, s -> "n");
        }
        ctx.step("after", String.class, s -> "a");
        return "ok";
    }
}
