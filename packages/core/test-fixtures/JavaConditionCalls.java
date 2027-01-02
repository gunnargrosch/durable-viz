package com.example.orders;

import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableHandler;

// DV-59, DV-51: durable calls in else-if heads and in loop conditions.
public class JavaConditionCalls extends DurableHandler<Order, String> {
    @Override
    protected String handleRequest(Order order, DurableContext ctx) {
        // A call in an else-if head runs only when the earlier conditions failed
        if (order.isVip()) {
            ctx.step("vip", String.class, s -> "v");
        } else if (ctx.step("check-credit", Boolean.class, s -> true)) {
            ctx.step("credit", String.class, s -> "c");
        } else {
            ctx.step("cash", String.class, s -> "s");
        }
        // A call in the head of an else-if with no durable body
        if (order.isGold()) {
            ctx.step("gold", String.class, s -> "g");
        } else if (ctx.step("check-stock", Boolean.class, s -> true)) {
            order.hold();
        }
        // A call in a while condition runs on every pass, first in the body
        while (ctx.step("poll", Boolean.class, s -> true)) {
            ctx.step("drain", String.class, s -> "d");
        }
        // A while with no durable body still draws its condition call
        while (ctx.step("more", Boolean.class, s -> true)) {
            order.tick();
        }
        // A for: the init runs once, the condition first in the body, the update last
        for (int i = ctx.step("start", Integer.class, s -> 0); ctx.step("limit", Boolean.class, s -> true); i = ctx.step("advance", Integer.class, s -> 1)) {
            ctx.step("page", String.class, s -> "p");
        }
        // A for-each runs its items once
        for (String item : ctx.step("items", List.class, s -> order.getItems())) {
            ctx.step("item", String.class, s -> item);
        }
        // A do-while runs its condition after the body
        do {
            ctx.step("try", String.class, s -> "t");
        } while (ctx.step("again", Boolean.class, s -> false));
        return "ok";
    }
}
