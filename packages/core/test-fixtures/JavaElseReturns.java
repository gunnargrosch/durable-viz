package com.example.orders;

import software.amazon.lambda.durable.DurableHandler;
import software.amazon.lambda.durable.DurableContext;

public class JavaElseReturns extends DurableHandler<Order, OrderResult> {
    @Override
    protected OrderResult handleRequest(Order order, DurableContext ctx) {
        ctx.step("load", Order.class, stepCtx -> order);

        if (order.isVip()) {
            ctx.step("vip", Boolean.class, stepCtx -> true);
        } else {
            ctx.step("reject", Boolean.class, stepCtx -> true);
            return new OrderResult("rejected", order.getId());
        }

        if (order.isUrgent()) {
            ctx.step("rush", Boolean.class, stepCtx -> true);
        } else {
            return new OrderResult("skipped", order.getId());
        }

        ctx.step("finish", Boolean.class, stepCtx -> true);
        return new OrderResult("completed", order.getId());
    }
}
