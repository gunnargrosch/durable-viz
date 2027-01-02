//! Example durable function: order processing workflow.
//!
//! Run: npx durable-viz examples/order_workflow.rs --open

use std::time::Duration;

use aws_durable_execution_sdk as durable;
use durable::Branch;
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

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Shipment {
    shipped: bool,
    tracking_id: String,
}

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    durable::init_default_subscriber()?;
    durable::run(|event: OrderEvent, ctx: durable::DurableContext| async move {
        // Validate and enrich the order
        let validated = event.clone();
        let order = ctx
            .step(move |_| async move { validate(validated).await })
            .name("validate-order")
            .await?;

        // Check inventory and reserve payment in parallel
        let items = order.items.clone();
        let total = order.total;
        let results = ctx
            .parallel(vec![
                Branch::new("check-inventory", move |child| async move {
                    child
                        .invoke::<serde_json::Value>("InventoryFunction", serde_json::json!({ "items": items }))
                        .name("check-inventory")
                        .await
                        .map_err(Into::into)
                }),
                Branch::new("reserve-payment", move |child| async move {
                    child
                        .invoke::<serde_json::Value>("PaymentFunction", serde_json::json!({ "total": total }))
                        .name("reserve-payment")
                        .await
                        .map_err(Into::into)
                }),
            ])
            .name("prepare-order")
            .await?;

        // Synthesize preparation results
        let succeeded = results.len();
        ctx.step(move |_| async move { review_results(succeeded).await })
            .name("review-results")
            .await?;

        // High-value orders need manager approval
        if event.total > 5000.0 {
            let pending = event.clone();
            let approval = ctx
                .wait_for_callback::<ApprovalResult>(move |_step_ctx, callback_id| async move { notify_manager(&pending, callback_id).await })
                .name("manager-approval")
                .timeout(Duration::from_secs(24 * 60 * 60))
                .await?;

            if !approval.approved {
                return Ok::<_, durable::BoxError>(serde_json::json!({
                    "status": "rejected",
                    "orderId": event.order_id,
                    "notes": approval.notes,
                }));
            }
        }

        // Fulfill the order
        let fulfilled = event.clone();
        let shipment = ctx
            .step(move |_| async move { fulfill_order(&fulfilled).await })
            .name("fulfill-order")
            .await?;

        Ok(serde_json::json!({
            "status": "completed",
            "orderId": event.order_id,
            "shipment": shipment,
        }))
    })
    .await
}

async fn validate(order: OrderEvent) -> Result<OrderEvent, durable::BoxError> {
    Ok(order)
}

async fn review_results(succeeded: usize) -> Result<serde_json::Value, durable::BoxError> {
    Ok(serde_json::json!({ "ready": true, "succeeded": succeeded }))
}

async fn fulfill_order(order: &OrderEvent) -> Result<Shipment, durable::BoxError> {
    Ok(Shipment {
        shipped: true,
        tracking_id: format!("TRK-{}", order.order_id),
    })
}

async fn notify_manager(order: &OrderEvent, callback_id: String) -> Result<(), durable::BoxError> {
    println!("Awaiting approval for {}: {callback_id}", order.order_id);
    Ok(())
}
