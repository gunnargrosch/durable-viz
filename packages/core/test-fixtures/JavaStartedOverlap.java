package com.example.orders;

import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableFuture;
import software.amazon.lambda.durable.DurableHandler;

public class JavaStartedOverlap extends DurableHandler<Order, OrderResult> {
    @Override
    protected OrderResult handleRequest(Order order, DurableContext ctx) {
        // a and b start together, a is awaited, c starts, then b and c are awaited: c overlaps b
        DurableFuture<String> a = ctx.stepAsync("a", String.class, s -> "a");
        DurableFuture<String> b = ctx.stepAsync("b", String.class, s -> "b");
        a.get();
        DurableFuture<String> c = ctx.stepAsync("c", String.class, s -> "c");
        b.get();
        c.get();
        ctx.step("after-overlap", String.class, s -> "done");

        // Work that runs between the starts and the awaits: one more branch, in order
        DurableFuture<String> x = ctx.stepAsync("x", String.class, s -> "x");
        DurableFuture<String> y = ctx.stepAsync("y", String.class, s -> "y");
        ctx.step("mid-one", String.class, s -> "1");
        if (order.isRush()) {
            ctx.step("mid-rush", String.class, s -> "r");
        }
        ctx.step("mid-two", String.class, s -> "2");
        x.get();
        y.get();

        // d is awaited before e starts: two operations, not a group
        DurableFuture<String> d = ctx.stepAsync("d", String.class, s -> "d");
        d.get();
        DurableFuture<String> e = ctx.stepAsync("e", String.class, s -> "e");
        e.get();
        return new OrderResult("ok", "ok");
    }
}
