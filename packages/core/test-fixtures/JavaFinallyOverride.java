package com.example.orders;

import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableHandler;

// DV-60: a finally block that ends with return or throw overrides the way the paths leave: its last unit ends the run.
public class JavaFinallyOverride extends DurableHandler<Order, String> {
    @Override
    protected String handleRequest(Order order, DurableContext ctx) {
        // A try with work and a catch: both go through the finally, which returns
        try {
            ctx.step("work", String.class, s -> "w");
        } catch (IllegalStateException e) {
            ctx.step("recover", String.class, s -> "r");
        } finally {
            ctx.step("audit", String.class, s -> "a");
            return "done";
        }
    }
}
