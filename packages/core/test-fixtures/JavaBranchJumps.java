package com.example.orders;

import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableHandler;

public class JavaBranchJumps extends DurableHandler<Order, String> {
    @Override
    protected String handleRequest(Order order, DurableContext ctx) {
        for (String line : order.getLines()) {
            ctx.step("check", String.class, s -> line);
            // continue after an if with durable work
            if (order.isStale()) {
                ctx.step("refresh", String.class, s -> line);
                if (order.isBroken()) {
                    ctx.step("quarantine", String.class, s -> line);
                }
                continue;
            }
            // break after a loop with durable work
            if (order.isDone()) {
                for (String part : order.getParts()) {
                    ctx.step("close", String.class, s -> part);
                }
                break;
            }
            ctx.step("pack", String.class, s -> line);
        }
        ctx.step("ship", String.class, s -> "s");
        return "ok";
    }
}
