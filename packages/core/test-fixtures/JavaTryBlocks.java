package com.example.orders;

import software.amazon.lambda.durable.DurableHandler;
import software.amazon.lambda.durable.DurableContext;

public class JavaTryBlocks extends DurableHandler<Order, OrderResult> {
    @Override
    protected OrderResult handleRequest(Order order, DurableContext ctx) {
        // One catch with work
        try {
            ctx.step("load", Order.class, s -> order);
            ctx.step("validate", Order.class, s -> order);
        } catch (ValidationException e) {
            ctx.step("reject", Boolean.class, s -> true);
        }

        // A catch that works, then rethrows
        try {
            ctx.step("charge", Boolean.class, s -> true);
        } catch (PaymentException e) {
            ctx.step("refund", Boolean.class, s -> true);
            throw e;
        }

        // An empty catch that rethrows
        try {
            ctx.step("reserve", Boolean.class, s -> true);
        } catch (IllegalStateException e) {
            throw new RuntimeException(e);
        }

        // An empty catch that swallows the error
        try {
            ctx.step("notify", Boolean.class, s -> true);
        } catch (Exception e) {
            logger.warn("notify failed", e);
        }

        // Several typed clauses, one with work and one without
        try {
            ctx.step("sync", Boolean.class, s -> true);
        } catch (TimeoutException | CallbackException e) {
            ctx.step("fallback", Boolean.class, s -> true);
        } catch (RuntimeException e) {
            logger.warn("sync failed", e);
        }

        // A return at the end of the try block, inside a branch
        if (order.isDryRun()) {
            try {
                ctx.step("simulate", Boolean.class, s -> true);
                return new OrderResult("simulated", order.getId());
            } catch (SimulationException e) {
                ctx.step("simulate-failed", Boolean.class, s -> true);
            }
        }

        // A finally block runs on both paths
        try {
            ctx.step("ship", Boolean.class, s -> true);
        } catch (ShippingException e) {
            ctx.step("reroute", Boolean.class, s -> true);
        } finally {
            ctx.step("release", Boolean.class, s -> true);
        }

        // A try in a loop, with a continue in the catch
        for (Item item : order.getItems()) {
            try {
                ctx.step("pack", Boolean.class, s -> true);
            } catch (PackingException e) {
                ctx.step("flag-item", Boolean.class, s -> true);
                continue;
            }
            ctx.step("label", Boolean.class, s -> true);
        }

        // A try in a child context
        ctx.runInChildContext("audit", Boolean.class, child -> {
            try {
                child.step("audit-write", Boolean.class, s -> true);
            } catch (AuditException e) {
                child.step("audit-retry", Boolean.class, s -> true);
            }
            return true;
        });

        // A try nested in a try
        try {
            ctx.step("outer", Boolean.class, s -> true);
            try {
                ctx.step("inner", Boolean.class, s -> true);
            } catch (InnerException e) {
                ctx.step("inner-fix", Boolean.class, s -> true);
            }
        } catch (OuterException e) {
            ctx.step("outer-fix", Boolean.class, s -> true);
        }

        // A try with no durable work, and a catch with work
        try {
            audit.record(order);
        } catch (AuditException e) {
            ctx.step("audit-fallback", Boolean.class, s -> true);
        }

        return new OrderResult("completed", order.getId());
    }
}
