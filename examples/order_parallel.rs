//! Example durable function: a short workflow that fans out into parallel checks.
//!
//! Run: npx durable-viz examples/order_parallel.rs --open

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

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    durable::init_default_subscriber()?;
    durable::run(|event: OrderEvent, ctx: durable::DurableContext| async move {
        let validated = event.clone();
        let order = ctx
            .step(move |_| async move { validate(validated).await })
            .name("validate-order")
            .await?;

        let items = order.items.clone();
        let total = order.total;
        let order_id = order.order_id.clone();
        let shipping_items = order.items.clone();
        let checks = ctx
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
                Branch::new("screen-fraud", move |child| async move {
                    child
                        .invoke::<serde_json::Value>("FraudFunction", serde_json::json!({ "orderId": order_id }))
                        .name("screen-fraud")
                        .await
                        .map_err(Into::into)
                }),
                Branch::new("quote-shipping", move |child| async move {
                    child
                        .invoke::<serde_json::Value>("ShippingFunction", serde_json::json!({ "items": shipping_items }))
                        .name("quote-shipping")
                        .await
                        .map_err(Into::into)
                }),
            ])
            .name("run-checks")
            .await?;

        let succeeded = checks.len();
        let confirmation = ctx
            .step(move |_| async move { confirm_order(succeeded).await })
            .name("confirm-order")
            .await?;

        Ok::<_, durable::BoxError>(serde_json::json!({
            "status": "completed",
            "orderId": event.order_id,
            "confirmation": confirmation,
        }))
    })
    .await
}

async fn validate(order: OrderEvent) -> Result<OrderEvent, durable::BoxError> {
    Ok(order)
}

async fn confirm_order(succeeded: usize) -> Result<serde_json::Value, durable::BoxError> {
    Ok(serde_json::json!({ "confirmed": true, "succeeded": succeeded }))
}
