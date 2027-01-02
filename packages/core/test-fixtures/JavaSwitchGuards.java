package com.example.orders;

import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableHandler;

// DV-55: a break guard after another statement on its line, and in a nested block of a case.
public class JavaSwitchGuards extends DurableHandler<Order, String> {
    @Override
    protected String handleRequest(Order order, DurableContext ctx) {
        switch (order.getMode()) {
            case "same":
                ctx.step("s1", String.class, s -> "s"); if (order.stop()) break; ctx.step("s2", String.class, s -> "s");
                break;
            case "nested":
                ctx.step("n1", String.class, s -> "n");
                if (order.flag()) {
                    ctx.step("n2", String.class, s -> "n");
                    if (order.stop()) break; // the comment stays with its line
                    ctx.step("n3", String.class, s -> "n");
                } else {
                    ctx.step("n4", String.class, s -> "n");
                    if (order.quit()) {
                        ctx.step("n5", String.class, s -> "n");
                        break;
                    }
                    ctx.step("n6", String.class, s -> "n");
                }
                break;
            case "block":
                {
                    ctx.step("k1", String.class, s -> "k");
                    if (order.stop()) break;
                    ctx.step("k2", String.class, s -> "k");
                }
                break;
            case "after":
                if (order.flag()) {
                    if (order.stop()) break;
                    ctx.step("f1", String.class, s -> "f");
                }
                ctx.step("f2", String.class, s -> "f");
                break;
            default:
                ctx.step("other", String.class, s -> "o");
        }
        ctx.step("finish", String.class, s -> "f");
        return "ok";
    }
}
