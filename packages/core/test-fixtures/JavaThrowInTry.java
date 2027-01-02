package com.example.orders;

import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableHandler;

public class JavaThrowInTry extends DurableHandler<Order, String> {
    @Override
    protected String handleRequest(Order order, DurableContext ctx) {
        // A guard and a branch that throw inside a try block go to the catch
        try {
            if (order.isBad()) throw new IllegalStateException("bad");
            ctx.step("reserve", String.class, s -> "r");
            if (order.isRisky()) {
                ctx.step("review", String.class, s -> "v");
                throw new IllegalStateException("risky");
            }
            if (order.isOk()) {
                ctx.step("charge", String.class, s -> "c");
            } else {
                throw new IllegalStateException("not ok");
            }
            ctx.step("ship", String.class, s -> "s");
        } catch (IllegalStateException e) {
            ctx.step("compensate", String.class, s -> "x");
        }

        // A rethrow from an inner catch goes to the outer try
        try {
            try {
                ctx.step("inner", String.class, s -> "i");
            } catch (IllegalStateException e) {
                throw e;
            }
            ctx.step("middle", String.class, s -> "m");
        } catch (RuntimeException e) {
            ctx.step("outer-recover", String.class, s -> "o");
        }

        // Outside a try, a throw goes to End
        if (order.isBroken()) throw new IllegalStateException("broken");
        ctx.step("finish", String.class, s -> "f");
        return "done";
    }
}
