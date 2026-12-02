package com.example.orders;

import software.amazon.lambda.durable.DurableHandler;
import software.amazon.lambda.durable.DurableContext;

public class JavaDynamicNames extends DurableHandler<Order, OrderResult> {
    @Override
    protected OrderResult handleRequest(Order order, DurableContext ctx) {
        ctx.step("load", Order.class, stepCtx -> order);
        ctx.step("enrich-" + order.getId(), Boolean.class, stepCtx -> true);
        ctx.step(String.format("audit-%s-%d", order.getId(), 3), Boolean.class, stepCtx -> true);
        ctx.step("plain", Boolean.class, stepCtx -> true);
        return new OrderResult("completed", order.getId());
    }
}
