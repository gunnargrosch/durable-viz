package com.example.orders;
import software.amazon.lambda.durable.DurableHandler;
import software.amazon.lambda.durable.DurableContext;
public class JavaGuardBraceless extends DurableHandler<String, String> {
    @Override
    protected String handleRequest(String in, DurableContext ctx) {
        ctx.step("load", String.class, s -> in);
        if (in.isEmpty())
            ctx.step("braceless-step", String.class, s -> in);
        if (in.isEmpty()) return "skipped";
        if (in == null)
            throw new IllegalArgumentException("x");
        ctx.step("finish", String.class, s -> in);
        return in;
    }
}
