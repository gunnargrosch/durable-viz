package com.example.orders;

import software.amazon.lambda.durable.DurableHandler;
import software.amazon.lambda.durable.DurableContext;

public class JavaGuardNested extends DurableHandler<Order, OrderResult> {
    @Override
    protected OrderResult handleRequest(Order order, DurableContext ctx) {
        ctx.step("load", Order.class, stepCtx -> order);

        if (order.isPremium()) {
            ctx.step("premium", Boolean.class, stepCtx -> true);
            if (order.isBlocked()) {
                return new OrderResult("blocked", order.getId());
            }
        }

        ctx.step("finish", Boolean.class, stepCtx -> true);
        return new OrderResult("completed", order.getId());
    }
}
