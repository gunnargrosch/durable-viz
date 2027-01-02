package com.example.orders;

import java.util.Map;

import software.amazon.lambda.durable.DurableConfig;
import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableHandler;
import software.amazon.lambda.durable.otel.OtelPlugin;
import software.amazon.lambda.durable.otel.OtelPluginConfig;

/**
 * Example durable function: the first steps of the order workflow, with the
 * OpenTelemetry plugin registered in invocation mode.
 *
 * Run: npx durable-viz examples/OrderWorkflowOtel.java --open
 */
public class OrderWorkflowOtel extends DurableHandler<OrderEvent, OrderResult> {

    @Override
    protected DurableConfig createConfiguration() {
        return DurableConfig.builder()
            .withPlugins(OtelPlugin.factory(
                OtelPlugin.Mode.INVOCATION,
                OtelPluginConfig.builder().workflowSpanName("OrderWorkflow").build()))
            .build();
    }

    @Override
    public OrderResult handleRequest(OrderEvent event, DurableContext ctx) {
        // Validate the order
        var order = ctx.step("validate-order", OrderEvent.class, stepCtx -> validate(event));

        // The manager approves every order
        var approval = ctx.waitForCallback("manager-approval", ApprovalResult.class,
            (callbackId, stepCtx) -> notifyManager(callbackId, event));

        // Fulfill the order
        var shipment = ctx.step("fulfill-order", Map.class,
            stepCtx -> Map.of("shipped", true, "approved", approval.isApproved(),
                "trackingId", "TRK-" + order.getOrderId()));

        return new OrderResult("completed", event.getOrderId(), shipment);
    }

    private OrderEvent validate(OrderEvent event) {
        var validated = new OrderEvent();
        validated.setOrderId(event.getOrderId());
        return validated;
    }

    private void notifyManager(String callbackId, OrderEvent event) {
        // Notify the approver with callbackId.
    }
}

class OrderEvent {
    private String orderId = "";

    public String getOrderId() { return orderId; }
    public void setOrderId(String orderId) { this.orderId = orderId; }
}

class ApprovalResult {
    private boolean approved;

    public boolean isApproved() { return approved; }
    public void setApproved(boolean approved) { this.approved = approved; }
}

class OrderResult {
    public String status;
    public String orderId;
    public Map<?, ?> shipment;

    public OrderResult() {}

    OrderResult(String status, String orderId, Map<?, ?> shipment) {
        this.status = status;
        this.orderId = orderId;
        this.shipment = shipment;
    }
}
