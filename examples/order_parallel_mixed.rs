//! Example durable function: ParallelMixed with differently typed branches.
//!
//! Run: npx durable-viz examples/order_parallel_mixed.rs --open

use std::collections::HashMap;
use std::time::Duration;

use aws_durable_execution_sdk as durable;
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize)]
struct ApprovalResult {
    approved: bool,
}

async fn handler(
    _event: serde_json::Value,
    ctx: durable::DurableContext,
) -> Result<serde_json::Value, durable::BoxError> {
    // Each branch keeps its own result type, and into_result reads it back.
    let mut branches = durable::BranchSet::new();

    let profile = branches.add("load-profile", |child| async move {
        child
            .step(|_| async { Ok(HashMap::from([("customerId".to_owned(), "c-1".to_owned())])) })
            .name("load-profile")
            .sub_type(durable::OperationSubType::new("ProfileLookup").unwrap())
            .await
            .map_err(Into::into)
    });

    let order_count = branches.add("count-orders", |child| async move {
        child
            .step(|_| async { Ok(3_u32) })
            .name("count-orders")
            .await
            .map_err(Into::into)
    });

    let reservation = branches.add("reserve-inventory", |child| async move {
        child
            .wait(Duration::from_secs(2))
            .name("inventory-delay")
            .await?;
        child
            .step(|_| async { Ok("reserved".to_owned()) })
            .name("reserve-inventory")
            .await
            .map_err(Into::into)
    });

    ctx.parallel_mixed(branches)
        .name("load-order")
        .max_concurrency(3)
        .await?;

    let customer = profile.into_result()?;
    let count = order_count.into_result()?;
    let inventory = reservation.into_result()?;

    // The approval comes after the fan-out has finished.
    ctx.wait_for_callback::<ApprovalResult>(|_step_ctx, _callback_id| async move { Ok(()) })
        .name("manager-approval")
        .await?;

    Ok(serde_json::json!({
        "customer": customer["customerId"],
        "orders": count,
        "inventory": inventory,
    }))
}

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    durable::init_default_subscriber()?;
    durable::run(handler).await
}
