package com.example.orders;

import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableHandler;

// DV-60: a finally that throws, on a try with no catch and on a try with no durable work.
public class JavaFinallyOverrideFlat extends DurableHandler<Order, String> {
    @Override
    protected String handleRequest(Order order, DurableContext ctx) {
        try {
            ctx.step("work", String.class, s -> "w");
        } finally {
            ctx.step("seal", String.class, s -> "s");
            throw new IllegalStateException("sealed");
        }
    }
}
