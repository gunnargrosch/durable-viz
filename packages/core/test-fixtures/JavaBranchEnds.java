package com.example.orders;

import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableHandler;

public class JavaBranchEnds extends DurableHandler<Order, String> {
    @Override
    protected String handleRequest(Order order, DurableContext ctx) {
        // A then-branch that ends with a return after an if with durable work
        if (order.isPrepaid()) {
            ctx.step("mark-paid", String.class, s -> "m");
            if (order.isRush()) {
                ctx.step("expedite", String.class, s -> "e");
            }
            return "prepaid";
        }

        // A try block that ends with a return after an if, a catch that ends with a throw after a loop
        try {
            ctx.step("load", String.class, s -> "l");
            if (order.isLarge()) {
                ctx.step("split", String.class, s -> "s");
            }
            return "loaded";
        } catch (IllegalStateException e) {
            ctx.step("recover", String.class, s -> "r");
            for (String line : order.getLines()) {
                ctx.step("restore", String.class, s -> line);
            }
            throw e;
        }
    }
}
