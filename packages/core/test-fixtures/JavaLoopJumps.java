public class JavaLoopJumps extends DurableHandler<Input, String> {
    @Override
    protected String handleRequest(Input input, DurableContext ctx) {
        for (Order order : input.getOrders()) {
            ctx.step("validate", String.class, c -> validate(order));
            if (order.isCancelled()) {
                continue;
            }
            if (order.isPoisoned()) {
                break;
            }
            ctx.step("charge", String.class, c -> charge(order));
        }

        for (Order order : input.getRetries()) {
            ctx.step("load", String.class, c -> load(order));
            if (order.isStale()) {
                ctx.step("refresh", String.class, c -> refresh(order));
                continue;
            }
            if (order.isBroken()) {
                ctx.step("quarantine", String.class, c -> quarantine(order));
                break;
            }
            ctx.step("ship", String.class, c -> ship(order));
        }

        ctx.runInChildContext("batch", String.class, child -> {
            while (more()) {
                child.step("fetch", String.class, c -> fetch());
                if (skipThis()) {
                    continue;
                }
                child.step("apply", String.class, c -> apply());
            }
            return "done";
        });

        do {
            ctx.step("poll", String.class, c -> poll());
            switch (mode()) {
                case 1:
                    if (quick()) {
                        break;
                    }
                    break;
                default:
                    break;
            }
        } while (again());

        ctx.step("finish", String.class, c -> finish());
        return "ok";
    }
}
