package com.example.orders;

import java.time.Duration;
import java.util.List;
import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableHandler;
import software.amazon.lambda.durable.config.CompletionConfig;
import software.amazon.lambda.durable.config.MapConfig;
import software.amazon.lambda.durable.config.WithRetryConfig;
import software.amazon.lambda.durable.retry.JitterStrategy;
import software.amazon.lambda.durable.retry.RetryStrategies;

public class JavaCompletionThresholds extends DurableHandler<List<String>, String> {
    @Override
    public String handleRequest(List<String> items, DurableContext ctx) {
        ctx.map("at-least", items, String.class,
            (item, index, child) -> child.step("a", String.class, s -> item),
            MapConfig.builder().completionConfig(CompletionConfig.minSuccessful(3)).build());
        ctx.map("tolerate-count", items, String.class,
            (item, index, child) -> child.step("b", String.class, s -> item),
            MapConfig.builder().completionConfig(CompletionConfig.toleratedFailureCount(2)).build());
        ctx.map("tolerate-ratio", items, String.class,
            (item, index, child) -> child.step("c", String.class, s -> item),
            MapConfig.builder().completionConfig(CompletionConfig.toleratedFailurePercentage(0.25)).build());
        ctx.map("constructed", items, String.class,
            (item, index, child) -> child.step("d", String.class, s -> item),
            MapConfig.builder().completionConfig(new CompletionConfig(1, 2, 0.5)).build());
        ctx.map("preset", items, String.class,
            (item, index, child) -> child.step("e", String.class, s -> item),
            MapConfig.builder().completionConfig(CompletionConfig.firstSuccessful()).build());

        ctx.withRetry("with-strategy",
            (attempt, retryCtx) -> retryCtx.step("f", String.class, s -> "f"),
            WithRetryConfig.builder()
                .retryStrategy(RetryStrategies.exponentialBackoff(3, Duration.ofSeconds(5), Duration.ofMinutes(1), 2.0, JitterStrategy.FULL))
                .build());
        ctx.withRetry("default-strategy", (attempt, retryCtx) -> retryCtx.step("g", String.class, s -> "g"));
        return "done";
    }
}
