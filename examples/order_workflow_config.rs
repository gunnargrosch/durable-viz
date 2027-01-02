//! Example durable function: order processing with the config options of each operation.
//!
//! Run: npx durable-viz examples/order_workflow_config.rs --open

use std::time::Duration;

use aws_durable_execution_sdk as durable;
use durable::builders::map_parallel::{CompletionConfig, NestingMode};
use durable::builders::wait_for_condition::WaitDecision;
use durable::builders::RetryStrategyConfig;
use serde::{Deserialize, Serialize};

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OrderEvent {
    order_id: String,
    items: Vec<String>,
    total: f64,
}

#[derive(Serialize, Deserialize)]
struct ApprovalResult {
    approved: bool,
    notes: Option<String>,
}

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    durable::init_default_subscriber()?;
    durable::run(|event: OrderEvent, ctx: durable::DurableContext| async move {
        // Validate the order once per attempt, even when the step is retried
        let validated = event.clone();
        let order = ctx
            .step(move |_| async move { Ok(validated) })
            .name("validate-order")
            .semantics(durable::StepSemantics::AtMostOncePerRetry)
            .sub_type(durable::OperationSubType::new("OrderValidation")?)
            .await?;

        // Reserve each item, four at a time, and tolerate two failures
        let reservations = ctx
            .map(order.items.clone(), |child, item: String, _idx| async move {
                let reservation = child
                    .step(move |_| async move { Ok(serde_json::json!({ "item": item, "reserved": true })) })
                    .name("reserve-item")
                    .await?;
                Ok(reservation)
            })
            .name("reserve-items")
            .nesting(NestingMode::Flat)
            .completion(CompletionConfig::builder().tolerated_failure_count(2).build()?)
            .max_concurrency(4)
            .await?;

        // Start fulfillment in another durable function, as a tenant
        let fulfillment = ctx
            .invoke::<serde_json::Value>("tenant-fulfillment", serde_json::json!({ "orderId": order.order_id }))
            .name("start-fulfillment")
            .tenant_id("tenant-abc-123")
            .await?;

        // Settle the ledger in a child context that writes no record of its own
        let settlement = ctx
            .run_in_child_context(|child| async move {
                let closed = child
                    .step(|_| async { Ok(serde_json::json!({ "closed": true })) })
                    .name("close-ledger")
                    .await?;
                Ok(closed)
            })
            .name("settlement")
            .virtual_context()
            .sub_type(durable::OperationSubType::new("Settlement")?)
            .await?;

        // Poll until the shipment is ready
        let shipment = ctx
            .wait_for_condition(|_step_ctx, polls: i32| async move { Ok(polls + 1) }, 0)
            .name("await-shipment")
            .wait_strategy_fn(|polls: i32, _attempt| {
                if polls >= 2 {
                    WaitDecision::complete()
                } else {
                    WaitDecision::continue_with(Duration::from_secs(1))
                }
            })
            .await?;

        // Ask a manager to approve, and wait for the answer
        let callback = ctx
            .create_callback::<ApprovalResult>()
            .name("manager-approval")
            .await?;
        let callback_id = callback.id().to_string();
        let order_id = order.order_id.clone();
        ctx.step(move |_| async move {
            println!("Awaiting approval for {order_id}: {callback_id}");
            Ok(serde_json::json!({ "notified": true }))
        })
        .name("notify-manager")
        .await?;
        let approval = callback.result().await?;

        // Charge the payment, and run the whole block again when it fails
        let total = order.total;
        let payment = ctx
            .with_retry(move |child, _attempt| async move {
                let charged = child
                    .step(move |_| async move { Ok(serde_json::json!({ "charged": true, "total": total })) })
                    .name("charge-payment")
                    .await?;
                Ok(charged)
            })
            .name("retry-payment")
            .retry_strategy_config(RetryStrategyConfig::builder().max_attempts(3).build())
            .await?;

        // Pack the order and create its label at the same time
        let packed = ctx
            .step(|_| async { Ok(serde_json::json!({ "packed": true })) })
            .name("pack-order")
            .future();
        let label = ctx
            .invoke::<serde_json::Value>("ShippingFunction", serde_json::json!({ "orderId": order.order_id }))
            .name("create-label")
            .future();
        let prepared = ctx.try_join_all([packed, label]).name("await-prepare").await?;

        ctx.step(|_| async { Ok(serde_json::json!({ "sent": true })) })
            .name("send-confirmation")
            .await?;

        Ok::<_, durable::BoxError>(serde_json::json!({
            "status": if approval.approved { "completed" } else { "rejected" },
            "orderId": order.order_id,
            "reserved": reservations.len(),
            "fulfillment": fulfillment,
            "settlement": settlement,
            "payment": payment,
            "shipment": shipment,
            "prepared": prepared,
        }))
    })
    .await
}
