package com.example.orders;

import java.util.ArrayList;
import java.util.List;
import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableFuture;
import software.amazon.lambda.durable.DurableHandler;

public class JavaLoopCombinators extends DurableHandler<Order, String> {
    @Override
    protected String handleRequest(Order order, DurableContext ctx) {
        // Branches added in a loop
        var parallel = ctx.parallel("regions");
        for (String region : order.getRegions()) {
            parallel.branch("region-" + region, String.class, c -> c.step("sync", String.class, s -> region));
        }
        parallel.get();
        ctx.step("between", String.class, s -> "b");
        // Branches added in a callback
        var fanout = ctx.parallel("zones");
        order.getZones().forEach(zone ->
            fanout.branch("zone-" + zone, String.class, c -> c.step("scan", String.class, s -> zone)));
        fanout.get();
        // A list filled in a loop, and awaited together
        List<DurableFuture<String>> futures = new ArrayList<>();
        for (String id : order.getIds()) {
            futures.add(ctx.stepAsync("fetch-" + id, String.class, s -> id));
        }
        DurableFuture.allOf(futures).get();
        ctx.step("finish", String.class, s -> "f");
        return "ok";
    }
}
