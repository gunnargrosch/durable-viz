package com.example.orders;

import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableHandler;

// DV-60: a finally that returns, on a try with no durable work and a catch with work that carries on.
public class JavaFinallyOverrideNoWork extends DurableHandler<Order, String> {
    @Override
    protected String handleRequest(Order order, DurableContext ctx) {
        try {
            order.validate();
        } catch (IllegalStateException e) {
            ctx.step("recover", String.class, s -> "r");
        } finally {
            ctx.step("close", String.class, s -> "c");
            return "closed";
        }
    }
}
