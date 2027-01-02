package com.example.orders;

import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableHandler;

// DV-62: a return in a forEach callback ends one pass of the loop, like a continue.
public class JavaForEachReturn extends DurableHandler<Order, String> {
    @Override
    protected String handleRequest(Order order, DurableContext ctx) {
        // A guard that returns, and a return after durable work
        order.getLines().forEach(line -> {
            if (line.isEmpty()) {
                return;
            }
            ctx.step("handle", String.class, s -> line);
            if (order.isUrgent()) {
                ctx.step("escalate", String.class, s -> line);
                return;
            }
            ctx.step("archive", String.class, s -> line);
        });
        // A return inside a loop in the callback ends the pass of the forEach, one loop out
        order.getParts().forEach(part -> {
            for (String item : part.getItems()) {
                if (item.isBroken()) {
                    return;
                }
                ctx.step("check", String.class, s -> item);
            }
        });
        // A return in a for loop is still the end of the run
        for (String tag : order.getTags()) {
            if (tag.isEmpty()) {
                return "empty";
            }
            ctx.step("tag", String.class, s -> tag);
        }
        ctx.step("finish", String.class, s -> "f");
        return "ok";
    }
}
