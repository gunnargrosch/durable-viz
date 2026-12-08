//! Example durable function: batch order processing with loops.
//!
//! Run: npx durable-viz examples/order_batch_loop.rs --open

use aws_durable_execution_sdk as durable;
use serde::Deserialize;

#[derive(Clone, Deserialize)]
struct Order {
    id: String,
    total: u64,
}

#[derive(Clone, Deserialize)]
struct Batch {
    orders: Vec<Order>,
}

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    durable::init_default_subscriber()?;
    durable::run(|batch: Batch, ctx: durable::DurableContext| async move {
        let loaded = batch.clone();
        ctx.step(move |_| async move { load_batch(&loaded).await })
            .name("load-batch")
            .await?;

        // Runs once per order. Each iteration is a separate set of checkpointed steps.
        for order in batch.orders.iter() {
            let checked = order.clone();
            ctx.step(move |_| async move { validate(&checked).await })
                .name("validate-order")
                .await?;

            if order.total > 10000 {
                let pending = order.clone();
                ctx.wait_for_callback::<serde_json::Value>(move |_step_ctx, callback_id| async move { notify_manager(&pending, callback_id).await })
                    .name("manager-approval")
                    .await?;
            }

            let charged = order.clone();
            ctx.step(move |_| async move { charge(&charged).await })
                .name("charge-order")
                .await?;
        }

        // Poll up to three times, waiting between attempts.
        for _attempt in 0..3 {
            ctx.wait(std::time::Duration::from_secs(30))
                .name("wait-for-settlement")
                .await?;
            let polled = batch.clone();
            ctx.step(move |_| async move { check_settlement(&polled).await })
                .name("check-settlement")
                .await?;
        }

        let summarized = batch.clone();
        let summary = ctx.step(move |_| async move { send_summary(&summarized).await })
            .name("send-summary")
            .await?;
        Ok::<_, durable::BoxError>(summary)
    })
    .await
}

async fn load_batch(batch: &Batch) -> Result<usize, durable::BoxError> {
    Ok(batch.orders.len())
}

async fn validate(order: &Order) -> Result<bool, durable::BoxError> {
    Ok(!order.id.is_empty())
}

async fn charge(order: &Order) -> Result<bool, durable::BoxError> {
    Ok(order.total > 0)
}

async fn check_settlement(batch: &Batch) -> Result<bool, durable::BoxError> {
    Ok(batch.orders.is_empty())
}

async fn send_summary(batch: &Batch) -> Result<String, durable::BoxError> {
    Ok(format!("completed {} orders", batch.orders.len()))
}

async fn notify_manager(order: &Order, callback_id: String) -> Result<(), durable::BoxError> {
    println!("Approval needed for {}: {callback_id}", order.id);
    Ok(())
}
