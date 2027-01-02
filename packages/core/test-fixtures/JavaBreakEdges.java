package com.example.orders;

import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableHandler;

// DV-55, DV-52: a region that starts with the guard that leaves it, two regions that start at one node, and a switch of only guards.
public class JavaBreakEdges extends DurableHandler<Order, String> {
    @Override
    protected String handleRequest(Order order, DurableContext ctx) {
        // The inner switch starts with a case that only leaves the outer one
        outer: switch (order.getKind()) {
            case "x":
                switch (order.getMode()) {
                    case "quit":
                        break outer;
                    default:
                        ctx.step("inner", String.class, s -> "i");
                }
                ctx.step("x1", String.class, s -> "x");
                break;
            default:
                ctx.step("y1", String.class, s -> "y");
        }
        // A block that starts with a switch: both leave at the same place
        blk: {
            switch (order.getKind()) {
                case "k":
                    ctx.step("k1", String.class, s -> "k");
                    if (order.stop()) break blk;
                    ctx.step("k2", String.class, s -> "k");
                    break;
                default:
                    ctx.step("k3", String.class, s -> "k");
            }
        }
        // Only guards: nothing to draw
        switch (order.getMode()) {
            case "a":
                if (order.stop()) break;
                break;
            default:
                break;
        }
        ctx.step("finish", String.class, s -> "f");
        return "ok";
    }
}
