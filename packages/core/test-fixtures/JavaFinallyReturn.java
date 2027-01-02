package com.example.orders;

import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableHandler;

public class JavaFinallyReturn extends DurableHandler<Order, String> {
    @Override
    protected String handleRequest(Order order, DurableContext ctx) {
        try {
            ctx.step("work", String.class, s -> "w");
        } catch (IllegalStateException e) {
            ctx.step("refund", String.class, s -> "r");
            return "failed";
        } catch (IllegalArgumentException e) {
            ctx.step("reject", String.class, s -> "x");
        } finally {
            ctx.step("cleanup", String.class, s -> "c");
        }
        ctx.step("after", String.class, s -> "a");
        return "ok";
    }
}
