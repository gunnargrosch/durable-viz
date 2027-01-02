package com.example.orders;

import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableHandler;

public class JavaLabeledLoops extends DurableHandler<Order, String> {
    @Override
    protected String handleRequest(Order order, DurableContext ctx) {
        outer:
        for (String line : order.getLines()) {
            ctx.step("open", String.class, s -> line);
            for (String part : order.getParts()) {
                ctx.step("inspect", String.class, s -> part);
                if (order.isSkippable()) {
                    continue outer;
                }
                if (order.isBlocked()) {
                    break outer;
                }
                if (order.isDuplicate()) {
                    ctx.step("merge", String.class, s -> part);
                    continue;
                }
                ctx.step("pick", String.class, s -> part);
            }
            ctx.step("close", String.class, s -> line);
        }
        ctx.step("ship", String.class, s -> "s");
        return "ok";
    }
}
