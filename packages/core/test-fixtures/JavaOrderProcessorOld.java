package com.example.orders;

import java.time.Duration;
import java.util.List;

import software.amazon.lambda.durable.DurableHandler;
import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.config.CallbackConfig;
import software.amazon.lambda.durable.config.WaitForCallbackConfig;

public class JavaOrderProcessorOld extends DurableHandler<Order, OrderResult> {

    private final OrderService orderService = new OrderService();
    private final InventoryService inventoryService = new InventoryService();
    private final PaymentService paymentService = new PaymentService();
    private final EmailService emailService = new EmailService();

    @Override
    public OrderResult handleRequest(Order order, DurableContext ctx) {
        // Step 1: Validate order
        var validated = ctx.step("validate-order", Order.class,
            stepCtx -> orderService.validate(order));

        // Step 2: Reserve inventory and process payment in parallel
        var parallel = ctx.parallel("prepare");
        parallel.branch("reserve-inventory", Reservation.class,
            branchCtx -> branchCtx.step("reserve", Reservation.class,
                stepCtx -> inventoryService.reserve(validated.getItems())));
        parallel.branch("process-payment", Payment.class,
            branchCtx -> branchCtx.step("charge", Payment.class,
                stepCtx -> paymentService.charge(validated.getPaymentMethod(), validated.getTotal())));
        parallel.get();

        // Step 3: Wait for shipping label
        ctx.wait("shipping-delay", Duration.ofMinutes(5));

        // Step 4: Invoke fulfillment service
        var shipment = ctx.invoke("fulfillment-service", "fulfillment-service",
            new ShipmentRequest(order.getId()),
            ShipmentResult.class);

        // Step 5: High-value orders need manager approval
        if (order.getTotal() > 10000) {
            var approval = ctx.waitForCallback("manager-approval", Approval.class,
                (callbackId, stepCtx) -> notifyManager(callbackId, order),
                WaitForCallbackConfig.builder()
                    .callbackConfig(CallbackConfig.builder().timeout(Duration.ofHours(24)).build())
                    .build());

            if (!approval.isApproved()) {
                return new OrderResult("rejected", order.getId());
            }
        }

        // Step 6: Send confirmation
        ctx.step("send-confirmation", Void.class,
            stepCtx -> emailService.sendConfirmation(order));

        return new OrderResult("completed", order.getId());
    }

    private void notifyManager(String callbackId, Order order) {
        // Send Slack/email notification with callbackId
    }
}

class OrderService {
    Order validate(Order order) { return order; }
}

class InventoryService {
    Reservation reserve(List<String> items) { return new Reservation(); }
}

class PaymentService {
    Payment charge(String paymentMethod, double total) { return new Payment(); }
}

class EmailService {
    Void sendConfirmation(Order order) { return null; }
}

class Order {
    private String id = "";
    private double total;
    private List<String> items = List.of();
    private String paymentMethod = "card";

    public String getId() { return id; }
    public void setId(String id) { this.id = id; }
    public double getTotal() { return total; }
    public void setTotal(double total) { this.total = total; }
    public List<String> getItems() { return items; }
    public void setItems(List<String> items) { this.items = items; }
    public String getPaymentMethod() { return paymentMethod; }
    public void setPaymentMethod(String paymentMethod) { this.paymentMethod = paymentMethod; }
}

class OrderResult {
    public String status;
    public String orderId;
    public OrderResult() {}
    OrderResult(String status, String orderId) { this.status = status; this.orderId = orderId; }
}

class Reservation { public boolean reserved = true; }
class Payment { public boolean charged = true; }
class ShipmentRequest {
    public String orderId;
    public ShipmentRequest() {}
    ShipmentRequest(String orderId) { this.orderId = orderId; }
}
class ShipmentResult { public boolean ok; }
class Approval {
    public boolean approved;
    public boolean isApproved() { return approved; }
}
