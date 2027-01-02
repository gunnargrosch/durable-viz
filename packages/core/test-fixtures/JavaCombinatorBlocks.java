package com.example.blocks;

import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableFuture;
import software.amazon.lambda.durable.DurableHandler;

public class JavaCombinatorBlocks extends DurableHandler<String, String> {

    @Override
    public String handleRequest(String input, DurableContext ctx) {
        ctx.step("start", String.class, s -> "s");

        // Members started outside, combinator inside try/catch.
        var charge = ctx.stepAsync("charge", String.class, s -> "a");
        var notify = ctx.stepAsync("notify", String.class, s -> "b");
        try {
            DurableFuture.allOf(charge, notify);
        } catch (RuntimeException e) {
            ctx.step("compensate", String.class, s -> "c");
        }

        // Combinator inside an if.
        var audit = ctx.stepAsync("audit", String.class, s -> "d");
        var index = ctx.stepAsync("index", String.class, s -> "e");
        if (input.isEmpty()) {
            DurableFuture.anyOf(audit, index);
        }

        // The name `pick` is declared in a block, and again later in the method body.
        if (input.isEmpty()) {
            var pick = ctx.stepAsync("block-pick", String.class, s -> "f");
            try {
                DurableFuture.allOf(pick);
            } catch (RuntimeException e) {
                ctx.step("block-failed", String.class, s -> "g");
            }
        }
        var pick = ctx.stepAsync("outer-pick", String.class, s -> "h");
        try {
            DurableFuture.allOf(pick);
        } catch (RuntimeException e) {
            ctx.step("pick-failed", String.class, s -> "i");
        }

        // Started in a loop, combined after it: stays unresolved.
        for (int i = 0; i < 3; i++) {
            var each = ctx.stepAsync("in-loop", String.class, s -> "j");
        }
        try {
            DurableFuture.allOf(each);
        } catch (RuntimeException e) {
            ctx.step("loop-failed", String.class, s -> "k");
        }

        // One outer member, one inline.
        var outerOne = ctx.stepAsync("outer-one", String.class, s -> "l");
        try {
            DurableFuture.allOf(outerOne, ctx.stepAsync("inline-one", String.class, s -> "m"));
        } catch (RuntimeException e) {
            ctx.step("mixed-failed", String.class, s -> "n");
        }

        return ctx.step("finish", String.class, s -> "o");
    }
}
