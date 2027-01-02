package com.example.orders;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

import software.amazon.lambda.durable.DurableContext;
import software.amazon.lambda.durable.DurableFuture;
import software.amazon.lambda.durable.DurableHandler;

public class Combinators extends DurableHandler<Order, OrderResult> {

    @Override
    public OrderResult handleRequest(Order order, DurableContext context) {
        context.step("validate-order", Order.class, stepCtx -> validateOrder(order));

        // Members in variables, passed by name.
        var orderFuture = context.runInChildContextAsync("order", String.class,
            childCtx -> childCtx.step("reserve-stock", String.class, sc -> reserve(order)));
        DurableFuture<String> inventoryFuture = context.stepAsync("inventory", String.class,
            stepCtx -> checkInventory(order));
        var shippingFuture = context.invokeAsync("shipping", "shipping-service",
            new ShipmentRequest(order.getId()), ShipmentResult.class);
        context.step("audit-start", Void.class, stepCtx -> audit(order));
        DurableFuture.allOf(orderFuture, inventoryFuture, shippingFuture);

        // Inline members, wrapped over several lines.
        var results = DurableFuture.allOf(
            context.stepAsync("charge-card", Payment.class, stepCtx -> charge(order)),
            context.waitAsync("settle-delay", Duration.ofSeconds(30)),
            context.waitForCallbackAsync("bank-approval", String.class,
                (callbackId, cbCtx) -> requestApproval(callbackId)));

        // A list of named futures.
        var emailFuture = context.stepAsync("send-email", Void.class, stepCtx -> email(order));
        var smsFuture = context.stepAsync("send-sms", Void.class, stepCtx -> sms(order));
        DurableFuture.allOf(List.of(emailFuture, smsFuture));

        // First to finish, success or failure.
        var primary = context.invokeAsync("primary-carrier", "carrier-a",
            new ShipmentRequest(order.getId()), ShipmentResult.class);
        var backup = context.invokeAsync("backup-carrier", "carrier-b",
            new ShipmentRequest(order.getId()), ShipmentResult.class);
        var carrier = DurableFuture.anyOf(primary, backup);

        var pushFuture = context.stepAsync("send-push", Void.class, stepCtx -> push(order));
        var slackFuture = context.stepAsync("send-slack", Void.class, stepCtx -> slack(order));
        DurableFuture.allOf(Arrays.asList(pushFuture, slackFuture));

        // A dynamic list built with a stream.
        var lineFutures = order.getItems().stream()
            .map(item -> context.stepAsync("price-" + item.getId(), Integer.class, stepCtx -> price(item)))
            .toList();
        DurableFuture.allOf(lineFutures);

        DurableFuture.allOf(order.getItems().stream()
            .map(item -> context.stepAsync("tax-" + item.getId(), Integer.class, stepCtx -> tax(item)))
            .toList());

        // A list filled by a loop: one dynamic branch.
        var futures = new ArrayList<DurableFuture<Integer>>();
        for (int i = 0; i < 3; i++) {
            futures.add(context.stepAsync("score-" + i, Integer.class, stepCtx -> score(order)));
        }
        DurableFuture.allOf(futures);

        // A future from a helper, mixed with one that resolves: only the second is drawn as a branch.
        var labelFuture = context.stepAsync("print-label", Void.class, stepCtx -> label(order));
        DurableFuture.anyOf(labelFuture, startRefund(context, order));

        context.step("send-confirmation", Void.class, stepCtx -> confirm(order));
        return new OrderResult("completed", order.getId());
    }

    private DurableFuture<Void> startRefund(DurableContext context, Order order) {
        return context.stepAsync("refund", Void.class, stepCtx -> refund(order));
    }
}
