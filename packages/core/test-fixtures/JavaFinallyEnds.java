package com.example.orders;

import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableHandler;

// DV-60: the try block and the catch both return, so the run ends after the finally block. A try with no
// durable work and a catch that returns still shows the finally twice (once per path).
public class JavaFinallyEnds extends DurableHandler<Order, String> {
    @Override
    protected String handleRequest(Order order, DurableContext ctx) {
        try {
            ctx.step("first", String.class, s -> "a");
            return "a";
        } catch (IllegalStateException e) {
            ctx.step("recover", String.class, s -> "b");
            return "b";
        } finally {
            ctx.step("close", String.class, s -> "c");
        }
    }
}
