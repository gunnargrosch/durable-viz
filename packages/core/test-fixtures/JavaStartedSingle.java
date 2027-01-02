package com.example.orders;

import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableFuture;
import software.amazon.lambda.durable.DurableHandler;

// DV-68: one start. With work before its await it is drawn side by side with that work; with nothing
// before its await, or only work after a condition, it stays a plain node.
public class JavaStartedSingle extends DurableHandler<Order, String> {
    @Override
    protected String handleRequest(Order order, DurableContext ctx) {
        // Nothing between the start and its await: a plain node
        DurableFuture<String> only = ctx.stepAsync("only", String.class, s -> "o");
        only.get();

        // The work comes after a condition, so it doesn't run with the start
        DurableFuture<String> early = ctx.stepAsync("early", String.class, s -> "e");
        if (order.isRush()) {
            ctx.step("in-if", String.class, s -> "i");
        }
        ctx.step("late", String.class, s -> "l");
        early.get();

        // The work before the condition runs with the start; the condition stays after the group
        DurableFuture<String> slow = ctx.stepAsync("slow", String.class, s -> "s");
        ctx.step("before", String.class, s -> "b");
        if (order.isRush()) {
            ctx.step("after-if", String.class, s -> "a");
        }
        slow.get();
        return "ok";
    }
}
