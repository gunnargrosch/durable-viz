package com.example.orders;

import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableHandler;

// DV-52: a labeled continue or break names a loop that is not the innermost one. The jump carries how many loops out it goes.
public class JavaLabeledDepth extends DurableHandler<Order, String> {
    @Override
    protected String handleRequest(Order order, DurableContext ctx) {
        outer:
        for (String line : order.getLines()) {
            ctx.step("open", String.class, s -> line);
            middle:
            for (String part : order.getParts()) {
                for (String item : order.getItems()) {
                    ctx.step("scan", String.class, s -> item);
                    // Guards: two loops out, and one loop out
                    if (order.isSkippable()) {
                        continue outer;
                    }
                    if (order.isBlocked()) {
                        break middle;
                    }
                    // A branch with durable work that ends with a jump, and an else that only jumps
                    if (order.isDuplicate()) {
                        ctx.step("merge", String.class, s -> item);
                        continue middle;
                    } else {
                        break outer;
                    }
                }
                // A catch with no durable work that continues the outer loop, from one loop in
                try {
                    ctx.step("seal", String.class, s -> part);
                } catch (IllegalStateException e) {
                    continue outer;
                }
                ctx.step("close-part", String.class, s -> part);
            }
            ctx.step("close-line", String.class, s -> line);
        }
        // A labeled loop and its jump inside a child context
        ctx.runInChildContext("nested", String.class, child -> {
            rows:
            for (String row : order.getRows()) {
                child.step("read-row", String.class, s -> row);
                for (String cell : order.getCells()) {
                    if (order.isEmptyCell()) {
                        continue rows;
                    }
                    child.step("read-cell", String.class, s -> cell);
                }
            }
            return "done";
        });
        // A labeled loop and its jump inside a parallel branch
        var checks = ctx.parallel("checks");
        checks.branch("scan", String.class, scanCtx -> {
            pages:
            for (String page : order.getPages()) {
                scanCtx.step("fetch-page", String.class, s -> page);
                for (String link : order.getLinks()) {
                    if (order.isDeadLink()) {
                        break pages;
                    }
                    scanCtx.step("follow", String.class, s -> link);
                }
            }
            return "scanned";
        });
        checks.get();
        ctx.step("ship", String.class, s -> "s");
        return "ok";
    }
}
