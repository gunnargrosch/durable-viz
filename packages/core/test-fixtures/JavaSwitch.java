package com.example.orders;

import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableHandler;

public class JavaSwitch extends DurableHandler<Order, String> {
    @Override
    protected String handleRequest(Order order, DurableContext ctx) {
        // A switch statement
        switch (order.getKind()) {
            case "card":
                ctx.step("charge-card", String.class, s -> "c");
                break;
            case "invoice":
            case "transfer":
                ctx.step("send-invoice", String.class, s -> "i");
                break;
            default:
                ctx.step("reject", String.class, s -> "r");
        }
        // A switch expression
        String label = switch (order.getSize()) {
            case 1 -> ctx.step("small", String.class, s -> "s");
            case 2, 3 -> {
                yield ctx.step("medium", String.class, s -> "m");
            }
            default -> "large";
        };
        // A break in a switch in a loop leaves the switch, and a continue goes on to the next item
        for (String line : order.getLines()) {
            ctx.step("read", String.class, s -> line);
            switch (line) {
                case "skip":
                    continue;
                case "stop":
                    return "stopped";
                case "pack":
                    ctx.step("pack", String.class, s -> line);
                    break;
                default:
                    break;
            }
            ctx.step("mark", String.class, s -> line);
        }
        return label;
    }
}
