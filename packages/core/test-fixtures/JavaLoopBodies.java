package com.example.orders;

import java.util.List;
import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableHandler;

public class JavaLoopBodies extends DurableHandler<Order, String> {
    @Override
    protected String handleRequest(Order order, DurableContext ctx) {
        // No braces
        for (String line : order.getLines())
            ctx.step("one", String.class, s -> line);
        // On one line
        for (String line : order.getLines()) ctx.step("two", String.class, s -> line);
        // A condition as the only statement
        while (order.hasMore())
            if (order.isOpen()) ctx.step("three", String.class, s -> "3");
        // The brace on the next line
        for (String line : order.getLines())
        {
            ctx.step("four", String.class, s -> line);
        }
        // Callbacks
        order.getLines().forEach(line -> ctx.step("five", String.class, s -> line));
        order.getParts().stream().forEach(part -> {
            ctx.step("six", String.class, s -> part);
        });
        // A callback with no durable work is not a loop
        order.getLines().forEach(line -> System.out.println(line));
        return "ok";
    }
}
