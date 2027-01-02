package com.example.orders;

import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableHandler;

// DV-55, DV-52: a break at any depth leaves the switch or labeled block, and a break outer leaves an outer one.
public class JavaBreakRegions extends DurableHandler<Order, String> {
    @Override
    protected String handleRequest(Order order, DurableContext ctx) {
        // A break in a branch, in an else and in a loop of a case, with more of the case after it
        sw: switch (order.getMode()) {
            case "branch":
                ctx.step("b1", String.class, s -> "b");
                if (order.flag()) {
                    ctx.step("b2", String.class, s -> "b");
                    if (order.stop()) break;
                    ctx.step("b3", String.class, s -> "b");
                }
                ctx.step("b4", String.class, s -> "b");
                break;
            case "else":
                if (order.flag()) {
                    ctx.step("e1", String.class, s -> "e");
                } else {
                    ctx.step("e2", String.class, s -> "e");
                    break sw;
                }
                ctx.step("e3", String.class, s -> "e");
                break;
            case "loop":
                for (String part : order.getParts()) {
                    ctx.step("l1", String.class, s -> "l");
                    if (part.isEmpty()) break sw;
                    ctx.step("l2", String.class, s -> "l");
                }
                ctx.step("l3", String.class, s -> "l");
                break;
            case "catch":
                try {
                    ctx.step("c1", String.class, s -> "c");
                } catch (IllegalStateException e) {
                    break;
                }
                ctx.step("c2", String.class, s -> "c");
                break;
            default:
                ctx.step("other", String.class, s -> "o");
        }
        ctx.step("after-switch", String.class, s -> "a");

        // A labeled block of several units: a break from a loop in it leaves the whole block
        blk: {
            for (String item : order.getItems()) {
                ctx.step("i1", String.class, s -> "i");
                if (item.isEmpty()) break blk;
            }
            ctx.step("i2", String.class, s -> "i");
            if (order.done()) break blk;
            ctx.step("i3", String.class, s -> "i");
        }
        ctx.step("after-block", String.class, s -> "a");

        // break outer from an inner switch leaves the outer labeled switch
        outer: switch (order.getKind()) {
            case "x":
                ctx.step("x1", String.class, s -> "x");
                switch (order.getMode()) {
                    case "inner":
                        ctx.step("n1", String.class, s -> "n");
                        if (order.stop()) break outer;
                        ctx.step("n2", String.class, s -> "n");
                        break;
                    default:
                        ctx.step("n3", String.class, s -> "n");
                }
                ctx.step("x2", String.class, s -> "x");
                break;
            default:
                ctx.step("y1", String.class, s -> "y");
        }
        ctx.step("after-outer", String.class, s -> "a");

        // break frame from a switch in a labeled block leaves the block
        frame: {
            ctx.step("f1", String.class, s -> "f");
            switch (order.getKind()) {
                case "z":
                    ctx.step("z1", String.class, s -> "z");
                    if (order.stop()) break frame;
                    ctx.step("z2", String.class, s -> "z");
                    break;
                default:
                    ctx.step("z3", String.class, s -> "z");
            }
            ctx.step("f2", String.class, s -> "f");
        }
        ctx.step("finish", String.class, s -> "f");
        return "ok";
    }
}
