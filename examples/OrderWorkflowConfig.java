package com.example.orders;

import java.time.Duration;
import java.util.List;
import java.util.Map;

import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableFuture;
import software.amazon.lambda.durable.DurableHandler;
import software.amazon.lambda.durable.config.CompletionConfig;
import software.amazon.lambda.durable.config.InvokeConfig;
import software.amazon.lambda.durable.config.MapConfig;
import software.amazon.lambda.durable.config.NestingType;
import software.amazon.lambda.durable.config.RunInChildContextConfig;
import software.amazon.lambda.durable.config.StepConfig;
import software.amazon.lambda.durable.config.StepSemantics;
import software.amazon.lambda.durable.config.WaitForConditionConfig;
import software.amazon.lambda.durable.config.WithRetryConfig;
import software.amazon.lambda.durable.model.WaitForConditionResult;
import software.amazon.lambda.durable.retry.JitterStrategy;
import software.amazon.lambda.durable.retry.RetryStrategies;
import software.amazon.lambda.durable.retry.WaitStrategies;

/**
 * Example durable function: order processing with the config options of each operation.
 *
 * Run: npx durable-viz examples/OrderWorkflowConfig.java --open
 */
public class OrderWorkflowConfig extends DurableHandler<OrderConfigEvent, OrderConfigResult> {

    @Override
    public OrderConfigResult handleRequest(OrderConfigEvent event, DurableContext ctx) {
        // Validate the order once per attempt, even when the step is retried
        var order = ctx.step("validate-order", OrderConfigEvent.class, stepCtx -> event,
            StepConfig.builder()
                .semanticsPerRetry(StepSemantics.AT_MOST_ONCE_PER_RETRY)
                .build());

        // Reserve each item, four at a time, and tolerate two failures
        var reservations = ctx.map("reserve-items", order.getItems(), Map.class,
            (item, index, branchCtx) -> branchCtx.step("reserve-item", Map.class,
                stepCtx -> Map.of("item", item, "reserved", true)),
            MapConfig.builder()
                .nestingType(NestingType.FLAT)
                .completionConfig(CompletionConfig.toleratedFailureCount(2))
                .maxConcurrency(4)
                .build());

        // Start fulfillment in another durable function, as a tenant
        var fulfillment = ctx.invoke("start-fulfillment", "tenant-fulfillment",
            Map.of("orderId", order.getOrderId()), Map.class,
            InvokeConfig.builder()
                .tenantId("tenant-abc-123")
                .build());

        // Settle the ledger in a child context that writes no record of its own
        var settlement = ctx.runInChildContext("settlement", Map.class,
            child -> child.step("close-ledger", Map.class, stepCtx -> Map.of("closed", true)),
            RunInChildContextConfig.builder()
                .isVirtual(true)
                .build());

        // Poll until the shipment is ready
        var shipment = ctx.waitForCondition("await-shipment", Integer.class,
            (polls, stepCtx) -> polls + 1 >= 2
                ? WaitForConditionResult.stopPolling(polls + 1)
                : WaitForConditionResult.continuePolling(polls + 1),
            WaitForConditionConfig.<Integer>builder()
                .initialState(0)
                .waitStrategy(WaitStrategies.fixedDelay(10, Duration.ofSeconds(1)))
                .build());

        // Ask a manager to approve, and wait for the answer
        var callback = ctx.createCallback("manager-approval", ApprovalResult.class);
        ctx.step("notify-manager", Map.class,
            stepCtx -> notifyManager(order, callback.callbackId()));
        var approval = callback.get();

        // Charge the payment, and run the whole block again when it fails
        var payment = ctx.withRetry("retry-payment",
            (attempt, retryCtx) -> retryCtx.step("charge-payment", Map.class,
                stepCtx -> Map.of("charged", true, "total", order.getTotal())),
            WithRetryConfig.builder()
                .retryStrategy(RetryStrategies.exponentialBackoff(3, Duration.ofSeconds(5), Duration.ofMinutes(1), 2.0,
                    JitterStrategy.FULL))
                .wrapInChildContext(true)
                .build());

        // Pack the order and create its label at the same time
        var packed = ctx.stepAsync("pack-order", Map.class, stepCtx -> Map.of("packed", true));
        var label = ctx.invokeAsync("create-label", "ShippingFunction",
            Map.of("orderId", order.getOrderId()), Map.class);
        var prepared = DurableFuture.allOf(packed, label);

        ctx.step("send-confirmation", Map.class, stepCtx -> Map.of("sent", true));

        return new OrderConfigResult(
            approval.isApproved() ? "completed" : "rejected",
            order.getOrderId(),
            reservations.succeeded().size(),
            fulfillment,
            settlement,
            payment,
            shipment,
            prepared);
    }

    private Map<?, ?> notifyManager(OrderConfigEvent order, String callbackId) {
        // Notify the approver with callbackId.
        return Map.of("notified", true);
    }
}

class OrderConfigEvent {
    private String orderId = "";
    private List<String> items = List.of();
    private double total;

    public String getOrderId() { return orderId; }
    public void setOrderId(String orderId) { this.orderId = orderId; }
    public List<String> getItems() { return items; }
    public void setItems(List<String> items) { this.items = items; }
    public double getTotal() { return total; }
    public void setTotal(double total) { this.total = total; }
}

class ApprovalResult {
    private boolean approved;
    private String notes;

    public boolean isApproved() { return approved; }
    public void setApproved(boolean approved) { this.approved = approved; }
    public String getNotes() { return notes; }
    public void setNotes(String notes) { this.notes = notes; }
}

class OrderConfigResult {
    public String status;
    public String orderId;
    public int reserved;
    public Map<?, ?> fulfillment;
    public Map<?, ?> settlement;
    public Map<?, ?> payment;
    public Integer shipment;
    public List<Map> prepared;

    public OrderConfigResult() {}

    OrderConfigResult(String status, String orderId, int reserved, Map<?, ?> fulfillment, Map<?, ?> settlement,
                      Map<?, ?> payment, Integer shipment, List<Map> prepared) {
        this.status = status;
        this.orderId = orderId;
        this.reserved = reserved;
        this.fulfillment = fulfillment;
        this.settlement = settlement;
        this.payment = payment;
        this.shipment = shipment;
        this.prepared = prepared;
    }
}
