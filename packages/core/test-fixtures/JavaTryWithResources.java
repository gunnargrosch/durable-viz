package com.example.orders;

import software.amazon.lambda.durable.DurableHandler;
import software.amazon.lambda.durable.DurableContext;

public class JavaTryWithResources extends DurableHandler<Order, OrderResult> {
    @Override
    protected OrderResult handleRequest(Order order, DurableContext ctx) {
        ctx.step("load", Order.class, stepCtx -> order);

        try (var parallel = ctx.parallel("analyze")) {
            parallel.branch("sentiment", String.class,
                branchCtx -> branchCtx.step("run-sentiment", String.class, stepCtx -> "ok"));
            parallel.branch("entities", String.class,
                branchCtx -> branchCtx.step("run-entities", String.class, stepCtx -> "ok"));
            parallel.get();
        } catch (Exception e) {
            ctx.step("recover", Boolean.class, stepCtx -> true);
            return new OrderResult("failed", order.getId());
        }

        ctx.step("finish", Boolean.class, stepCtx -> true);
        return new OrderResult("completed", order.getId());
    }
}
