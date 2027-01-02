package com.example.orders;

import java.time.Duration;
import java.util.List;
import java.util.Map;

import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableHandler;
import software.amazon.lambda.durable.config.CallbackConfig;
import software.amazon.lambda.durable.config.WaitForCallbackConfig;

/**
 * Example durable function: order processing workflow.
 *
 * Run: npx durable-viz examples/OrderWorkflow.java --open
 */
public class OrderWorkflow extends DurableHandler<OrderEvent, OrderResult> {

    @Override
    public OrderResult handleRequest(OrderEvent event, DurableContext ctx) {
        // Validate and enrich the order
        var order = ctx.step("validate-order", OrderEvent.class, stepCtx -> validate(event));

        // Check inventory and reserve payment in parallel
        var parallel = ctx.parallel("prepare-order");
        parallel.branch("check-inventory", Map.class,
            branchCtx -> branchCtx.invoke("check-inventory", "InventoryFunction",
                Map.of("items", order.getItems()), Map.class));
        parallel.branch("reserve-payment", Map.class,
            branchCtx -> branchCtx.invoke("reserve-payment", "PaymentFunction",
                Map.of("total", order.getTotal()), Map.class));
        var results = parallel.get();

        // Synthesize preparation results
        var preparation = ctx.step("review-results", Map.class,
            stepCtx -> Map.of("ready", true, "succeeded", results.succeeded()));

        // High-value orders need manager approval
        if (event.getTotal() > 5000) {
            var approval = ctx.waitForCallback("manager-approval", ApprovalResult.class,
                (callbackId, stepCtx) -> notifyManager(callbackId, event),
                WaitForCallbackConfig.builder()
                    .callbackConfig(CallbackConfig.builder().timeout(Duration.ofHours(24)).build())
                    .build());

            if (!approval.isApproved()) {
                return new OrderResult("rejected", event.getOrderId(), approval.getNotes(), null);
            }
        }

        // Fulfill the order
        var shipment = ctx.step("fulfill-order", Map.class,
            stepCtx -> Map.of("shipped", true, "trackingId", "TRK-" + event.getOrderId()));

        return new OrderResult("completed", event.getOrderId(), null, shipment);
    }

    private OrderEvent validate(OrderEvent event) {
        var validated = new OrderEvent();
        validated.setOrderId(event.getOrderId());
        validated.setItems(event.getItems());
        validated.setTotal(event.getTotal());
        return validated;
    }

    private void notifyManager(String callbackId, OrderEvent event) {
        // Notify the approver with callbackId.
    }
}

class OrderEvent {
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

class OrderResult {
    public String status;
    public String orderId;
    public String notes;
    public Map<?, ?> shipment;

    public OrderResult() {}

    OrderResult(String status, String orderId, String notes, Map<?, ?> shipment) {
        this.status = status;
        this.orderId = orderId;
        this.notes = notes;
        this.shipment = shipment;
    }
}
