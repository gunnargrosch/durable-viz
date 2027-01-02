package com.example.orders;

import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableHandler;

// DV-60: a try with no durable work, a catch with durable work and a finally, where the paths leave
// differently: the finally is drawn once.
public class JavaFinallyOnce extends DurableHandler<Order, String> {
    @Override
    protected String handleRequest(Order order, DurableContext ctx) {
        // The try block returns, the catch carries on
        try {
            order.validate();
            return "valid";
        } catch (IllegalStateException e) {
            ctx.step("recover", String.class, s -> "r");
        } finally {
            ctx.step("cleanup", String.class, s -> "c");
        }
        // Two catches: the first returns, the second carries on, and so does the block
        try {
            order.check();
        } catch (IllegalArgumentException e) {
            ctx.step("reject", String.class, s -> "x");
            return "rejected";
        } catch (IllegalStateException e) {
            ctx.step("retry", String.class, s -> "y");
        } finally {
            ctx.step("release", String.class, s -> "z");
        }
        // In a loop: the catch continues, the block carries on
        for (String item : order.getItems()) {
            try {
                order.apply(item);
            } catch (IllegalStateException e) {
                ctx.step("skip", String.class, s -> "s");
                continue;
            } finally {
                ctx.step("tick", String.class, s -> "t");
            }
            ctx.step("applied", String.class, s -> "a");
        }
        ctx.step("finish", String.class, s -> "f");
        return "ok";
    }
}
