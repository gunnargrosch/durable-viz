package com.example.checks;

import software.amazon.lambda.durable.DurableHandler;
import software.amazon.lambda.durable.DurableContext;

public class JavaParallelBranches extends DurableHandler<Basket, BasketResult> {
    @Override
    protected BasketResult handleRequest(Basket basket, DurableContext ctx) {
        var loaded = ctx.step("load-basket", Basket.class, stepCtx -> basket);

        var checks = ctx.parallel("run-checks");
        // Branches may be method references [like this one] (see stockBranch)
        checks.branch("stock", Boolean.class, this::stockBranch);
        checks.branch("fraud", Boolean.class, branchCtx -> {
            var profile = branchCtx.step("load-profile", Profile.class, stepCtx -> loadProfile(basket));
            return branchCtx.step("score-fraud", Boolean.class, stepCtx -> score(profile));
        });
        checks.branch("tax", Boolean.class,
            branchCtx -> branchCtx.step("compute-tax", Boolean.class, stepCtx -> true));
        checks.branch("audit", Boolean.class, this::auditBranch);
        checks.branch("shipping", Boolean.class, makeShippingBranch(basket));
        checks.get();

        var enriched = ctx.map("enrich-lines", basket.getLines(), Line.class,
            (line, index, lineCtx) -> lineCtx.step("enrich-" + index, Line.class,
                stepCtx -> enrich(line)));

        ctx.step("finish", Boolean.class, stepCtx -> true);
        return new BasketResult(
            "done",
            basket.getId()
        );
    }

    private Boolean stockBranch(DurableContext stockCtx) {
        return stockCtx.step("check-stock", Boolean.class, stepCtx -> true);
    }

    private Boolean auditBranch(DurableContext auditCtx) {
        return audit(auditCtx);
    }

    private BranchFunction<Boolean> makeShippingBranch(Basket basket) {
        return shipCtx -> shipCtx.step("quote-shipping", Boolean.class, stepCtx -> true);
    }
}
