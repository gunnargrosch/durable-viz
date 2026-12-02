package com.example.checks;

import software.amazon.lambda.durable.DurableHandler;
import software.amazon.lambda.durable.DurableContext;

public class JavaElseIfTry extends DurableHandler<Basket, BasketResult> {
    @Override
    protected BasketResult handleRequest(Basket basket, DurableContext ctx) {
        ctx.step("load", Basket.class, stepCtx -> basket);

        try {
            ctx.step("charge", Boolean.class, stepCtx -> true);
        } catch (PaymentException error) {
            ctx.step("refund", Boolean.class, stepCtx -> true);
            return new BasketResult("failed", basket.getId());
        }

        if (basket.isVip()) {
            ctx.step("vip-perk", Boolean.class, stepCtx -> true);
        } else if (basket.getTotal() > 100) {
            ctx.step("discount", Boolean.class, stepCtx -> true);
            try {
                ctx.step("notify", Boolean.class, stepCtx -> true);
            } catch (NotifyException error) {
                ctx.step("log-failure", Boolean.class, stepCtx -> true);
            } catch (QueueException | TimeoutException error) {
                ctx.step("log-other", Boolean.class, stepCtx -> true);
            }
        } else {
            ctx.step("standard", Boolean.class, stepCtx -> true);
        }

        if (basket.isGift()) {
            logGift(basket);
        } else {
            ctx.step("plain-wrap", Boolean.class, stepCtx -> true);
        }

        ctx.step("finish", Boolean.class, stepCtx -> true);
        return new BasketResult("completed", basket.getId());
    }
}
