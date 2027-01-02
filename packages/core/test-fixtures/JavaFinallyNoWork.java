package com.example.orders;

import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableHandler;

// DV-60: a try block with no durable work has no try node to carry the finally block.
public class JavaFinallyNoWork extends DurableHandler<Order, String> {
    @Override
    protected String handleRequest(Order order, DurableContext ctx) {
        try {
            order.validate();
        } catch (IllegalStateException e) {
            ctx.step("recover", String.class, s -> "r");
            return "failed";
        } finally {
            ctx.step("cleanup", String.class, s -> "c");
        }
        ctx.step("after", String.class, s -> "a");
        return "ok";
    }
}
