package com.example.orders;

import software.amazon.lambda.durable.DurableHandler;
import software.amazon.lambda.durable.DurableContext;

public class JavaGuardClause extends DurableHandler<Order, OrderResult> {
    @Override
    protected OrderResult handleRequest(Order order, DurableContext ctx) {
        ctx.step("load", Order.class, stepCtx -> order);

        if (order.isSkipped()) {
            return new OrderResult("skipped", order.getId());
        }

        ctx.step("finish", Boolean.class, stepCtx -> true);
        return new OrderResult("completed", order.getId());
    }
}
