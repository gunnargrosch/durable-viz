package com.example.orders;

import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableHandler;

public class JavaElseJumps extends DurableHandler<Order, String> {
    @Override
    protected String handleRequest(Order order, DurableContext ctx) {
        for (String line : order.getLines()) {
            ctx.step("load", String.class, s -> line);
            if (order.isGood()) {
                ctx.step("use", String.class, s -> line);
            } else {
                continue;
            }
            ctx.step("save", String.class, s -> line);
        }
        for (String line : order.getRetries()) {
            ctx.step("try-load", String.class, s -> line);
            if (order.isFresh()) {
                ctx.step("try-use", String.class, s -> line);
            } else {
                break;
            }
            ctx.step("try-save", String.class, s -> line);
        }
        if (order.isPaid()) {
            ctx.step("paid", String.class, s -> "p");
        } else {
            return "unpaid";
        }
        ctx.step("done", String.class, s -> "d");
        return "ok";
    }
}
