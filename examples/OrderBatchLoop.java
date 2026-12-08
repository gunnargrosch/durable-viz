package com.example.orders;

import java.time.Duration;
import java.util.List;

import software.amazon.lambda.durable.DurableHandler;
import software.amazon.lambda.durable.DurableContext;

/**
 * Example durable function: batch order processing with loops.
 *
 * Run: npx durable-viz examples/OrderBatchLoop.java --open
 */
public class OrderBatchLoop extends DurableHandler<Batch, BatchResult> {

    private final BatchService batchService = new BatchService();
    private final OrderService orderService = new OrderService();
    private final PaymentService paymentService = new PaymentService();
    private final SettlementService settlementService = new SettlementService();
    private final SummaryService summaryService = new SummaryService();

    @Override
    public BatchResult handleRequest(Batch batch, DurableContext ctx) {
        ctx.step("load-batch", Batch.class, stepCtx -> batchService.load(batch));

        // Runs once per order. Each iteration is a separate set of checkpointed steps.
        for (Order order : batch.getOrders()) {
            ctx.step("validate-order", Order.class, stepCtx -> orderService.validate(order));

            if (order.getTotal() > 10000) {
                ctx.waitForCallback("manager-approval", Object.class, (callbackId, stepCtx) -> notifyManager(callbackId, order));
            }

            ctx.step("charge-order", Payment.class, stepCtx -> paymentService.charge(order));
        }

        // Poll up to three times, waiting between attempts.
        for (int attempt = 0; attempt < 3; attempt++) {
            ctx.wait("wait-for-settlement", Duration.ofSeconds(30));
            ctx.step("check-settlement", Boolean.class, stepCtx -> settlementService.check(batch));
        }

        return ctx.step("send-summary", BatchResult.class, stepCtx -> summaryService.send(batch));
    }

    private void notifyManager(String callbackId, Order order) {
        // Notify the approver with callbackId.
    }
}

class BatchService { Batch load(Batch batch) { return batch; } }
class OrderService { Order validate(Order order) { return order; } }
class PaymentService { Payment charge(Order order) { return new Payment(); } }
class SettlementService { Boolean check(Batch batch) { return false; } }
class SummaryService { BatchResult send(Batch batch) { return new BatchResult(); } }

class Batch {
    private List<Order> orders = List.of();
    public List<Order> getOrders() { return orders; }
    public void setOrders(List<Order> orders) { this.orders = orders; }
}

class Order {
    private String id = "";
    private double total;
    public String getId() { return id; }
    public void setId(String id) { this.id = id; }
    public double getTotal() { return total; }
    public void setTotal(double total) { this.total = total; }
}

class Payment { public boolean charged = true; }
class BatchResult { public String status = "completed"; }
