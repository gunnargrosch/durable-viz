package com.example.orders;

import java.time.Duration;
import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableFuture;
import software.amazon.lambda.durable.DurableHandler;

public class JavaStartedTogether extends DurableHandler<Order, OrderResult> {
    @Override
    protected OrderResult handleRequest(Order order, DurableContext ctx) {
        // Two child contexts started, then awaited one at a time
        var payment = ctx.runInChildContextAsync("payment", String.class, c -> c.step("authorize", String.class, s -> "ok"));
        var inventory = ctx.runInChildContextAsync("inventory", String.class, c -> c.step("reserve", String.class, s -> "ok"));
        String paid = payment.get();
        String reserved = inventory.get();
        ctx.step("ship", String.class, s -> "shipped");

        // A step, a wait, an invoke and a callback, started in any order and awaited in another
        DurableFuture<String> charge = ctx.stepAsync("charge", String.class, s -> "charged");
        DurableFuture<Void> coolDown = ctx.waitAsync("cool-down", Duration.ofSeconds(30));
        DurableFuture<Score> score = ctx.invokeAsync("score", "scorer", order, Score.class);
        var approval = ctx.createCallback("approval", String.class);
        approval.get();
        coolDown.get();
        score.get();
        charge.get();

        // One operation started early and awaited late, alone
        DurableFuture<String> slow = ctx.stepAsync("slow", String.class, s -> "slow");
        ctx.step("prepare", String.class, s -> "prepared");
        slow.get();

        // Started together, and two of them passed to allOf: the combinator wins
        DurableFuture<String> left = ctx.stepAsync("left", String.class, s -> "l");
        DurableFuture<String> right = ctx.stepAsync("right", String.class, s -> "r");
        DurableFuture<String> extra = ctx.stepAsync("extra", String.class, s -> "e");
        DurableFuture.allOf(left, right);
        extra.get();

        // An operation between the starts and the awaits
        DurableFuture<String> first = ctx.stepAsync("first", String.class, s -> "1");
        DurableFuture<String> second = ctx.stepAsync("second", String.class, s -> "2");
        ctx.step("between", String.class, s -> "b");
        first.get();
        second.get();

        // A group inside a child context
        ctx.runInChildContext("inner", String.class, inner -> {
            var one = inner.stepAsync("inner-one", String.class, s -> "1");
            var two = inner.stepAsync("inner-two", String.class, s -> "2");
            one.get();
            return two.get();
        });

        // A group inside a loop body
        for (var line : order.getLines()) {
            var pick = ctx.stepAsync("pick", String.class, s -> "p");
            var pack = ctx.stepAsync("pack", String.class, s -> "k");
            pick.get();
            pack.get();
        }

        // Awaited inside a branch: left as it is
        DurableFuture<String> audit = ctx.stepAsync("audit", String.class, s -> "a");
        DurableFuture<String> notify = ctx.stepAsync("notify", String.class, s -> "n");
        if (order.isRush()) {
            audit.get();
            notify.get();
        }

        // Never awaited: left as it is
        ctx.stepAsync("fire", String.class, s -> "f");
        var forget = ctx.stepAsync("forget", String.class, s -> "g");

        return new OrderResult(paid, reserved);
    }
}
