package com.example.orders;

import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableHandler;

public class JavaShortCircuit extends DurableHandler<Order, String> {
    @Override
    protected String handleRequest(Order order, DurableContext ctx) {
        boolean ok = order.isValid();
        boolean audited = ok && ctx.step("audit", Boolean.class, s -> true);
        boolean fallback = ok || ctx.step("recheck", Boolean.class, s -> true);
        boolean both = ok && order.isPaid() && ctx.step("both", Boolean.class, s -> true);
        // An operation in the condition of an if runs before the decision
        if (ctx.step("approve", Boolean.class, s -> true)) {
            ctx.step("approved", String.class, s -> "a");
        }
        // And one on the right of && in that condition runs only when the left side is true
        if (ok && ctx.step("score", Boolean.class, s -> true)) {
            ctx.step("scored", String.class, s -> "s");
        }
        return "ok";
    }
}
