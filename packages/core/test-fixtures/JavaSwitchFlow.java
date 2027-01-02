package com.example.orders;

import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableHandler;

// DV-55: a case with no break runs on into the next case, and a break inside an if leaves the switch.
public class JavaSwitchFlow extends DurableHandler<Order, String> {
    @Override
    protected String handleRequest(Order order, DurableContext ctx) {
        // Fall through: gold runs on into silver, silver ends with a break
        switch (order.getLevel()) {
            case "gold":
                ctx.step("gold-perk", String.class, s -> "g");
            case "silver":
                ctx.step("silver-perk", String.class, s -> "s");
                break;
            case "bronze":
                ctx.step("bronze-perk", String.class, s -> "b");
                break;
            default:
                ctx.step("basic", String.class, s -> "d");
        }
        // Fall through past a case with no durable work, and into default
        switch (order.getKind()) {
            case "a":
                ctx.step("a", String.class, s -> "a");
            case "b":
                order.log();
            default:
                ctx.step("rest", String.class, s -> "r");
        }
        // A break guard: what follows runs only when the guard doesn't hold
        switch (order.getMode()) {
            case "fast":
                ctx.step("first", String.class, s -> "f");
                if (order.skipRest()) {
                    break;
                }
                ctx.step("second", String.class, s -> "s");
                break;
            case "slow":
                if (order.isQuiet()) break;
                ctx.step("work", String.class, s -> "w");
                break;
            case "full":
                if (order.isPartial()) {
                    ctx.step("partial", String.class, s -> "p");
                    break;
                }
                ctx.step("whole", String.class, s -> "h");
                if (order.isRetired()) break;
                ctx.step("archive", String.class, s -> "a");
                return "archived";
            default:
                ctx.step("other", String.class, s -> "o");
        }
        ctx.step("finish", String.class, s -> "x");
        return "ok";
    }
}
