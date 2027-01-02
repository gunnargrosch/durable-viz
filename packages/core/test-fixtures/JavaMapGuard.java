package com.example;

import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableHandler;
import java.util.List;

// DV-40: a map whose item function has a guard but no durable operation.
public class JavaMapGuard extends DurableHandler<List<String>, String> {
    @Override
    protected String handleRequest(List<String> items, DurableContext ctx) {
        ctx.map("check", items, String.class, (item, index, child) -> {
            if (item.equals("fail")) {
                throw new IllegalStateException("item failed");
            }
            return item;
        });
        return "ok";
    }
}
