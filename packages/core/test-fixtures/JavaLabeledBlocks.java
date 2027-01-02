package com.example.orders;

import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableHandler;

// DV-52: a label on a switch or a bare block, and a break that names it.
public class JavaLabeledBlocks extends DurableHandler<Order, String> {
    @Override
    protected String handleRequest(Order order, DurableContext ctx) {
        // A labeled switch in a loop: break sw leaves the switch, the loop goes on
        for (String item : order.getItems()) {
            sw: switch (item) {
                case "a":
                    ctx.step("a1", String.class, s -> "a");
                    if (order.stop()) {
                        ctx.step("a-stop", String.class, s -> "a");
                        break sw;
                    }
                    ctx.step("a2", String.class, s -> "a");
                    break sw;
                default:
                    ctx.step("other", String.class, s -> "o");
            }
            ctx.step("each", String.class, s -> "e");
        }
        // A labeled block: what follows the guard runs only when it doesn't hold
        blk: {
            ctx.step("b1", String.class, s -> "b");
            if (order.skip()) break blk;
            ctx.step("b2", String.class, s -> "b");
        }
        // The label on the line before the block, and a guard with work before its break
        late:
        {
            ctx.step("c1", String.class, s -> "c");
            if (order.flag()) {
                ctx.step("c2", String.class, s -> "c");
                break late;
            }
            ctx.step("c3", String.class, s -> "c");
        }
        // A block in a loop: break inner leaves the block, not the loop
        for (String part : order.getParts()) {
            inner: {
                if (part.isEmpty()) break inner;
                ctx.step("part", String.class, s -> "p");
            }
            ctx.step("tally", String.class, s -> "t");
        }
        ctx.step("finish", String.class, s -> "f");
        return "ok";
    }
}
