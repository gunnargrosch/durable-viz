package com.example.orders;

import java.util.List;
import java.util.Map;

import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableHandler;

/**
 * Example durable function: a short workflow that fans out into parallel checks.
 *
 * Run: npx durable-viz examples/OrderParallel.java --open
 */
public class OrderParallel extends DurableHandler<OrderParallelEvent, OrderParallelResult> {

    @Override
    public OrderParallelResult handleRequest(OrderParallelEvent event, DurableContext ctx) {
        var order = ctx.step("validate-order", OrderParallelEvent.class, stepCtx -> validate(event));

        var parallel = ctx.parallel("run-checks");
        parallel.branch("check-inventory", Map.class,
            branchCtx -> branchCtx.invoke("check-inventory", "InventoryFunction",
                Map.of("items", order.getItems()), Map.class));
        parallel.branch("reserve-payment", Map.class,
            branchCtx -> branchCtx.invoke("reserve-payment", "PaymentFunction",
                Map.of("total", order.getTotal()), Map.class));
        parallel.branch("screen-fraud", Map.class,
            branchCtx -> branchCtx.invoke("screen-fraud", "FraudFunction",
                Map.of("orderId", order.getOrderId()), Map.class));
        parallel.branch("quote-shipping", Map.class,
            branchCtx -> branchCtx.invoke("quote-shipping", "ShippingFunction",
                Map.of("items", order.getItems()), Map.class));
        var checks = parallel.get();

        var confirmation = ctx.step("confirm-order", Map.class,
            stepCtx -> Map.of("confirmed", true, "succeeded", checks.succeeded()));

        return new OrderParallelResult("completed", event.getOrderId(), confirmation);
    }

    private OrderParallelEvent validate(OrderParallelEvent event) {
        var validated = new OrderParallelEvent();
        validated.setOrderId(event.getOrderId());
        validated.setItems(event.getItems());
        validated.setTotal(event.getTotal());
        return validated;
    }
}

class OrderParallelEvent {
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

class OrderParallelResult {
    public String status;
    public String orderId;
    public Map<?, ?> confirmation;

    public OrderParallelResult() {}

    OrderParallelResult(String status, String orderId, Map<?, ?> confirmation) {
        this.status = status;
        this.orderId = orderId;
        this.confirmation = confirmation;
    }
}
