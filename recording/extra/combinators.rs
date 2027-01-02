//! Recording-only handler: try_join_all, join_all with a member that fails, select_ok
//! and tokio::join!, which none of the examples have. Not part of ../examples.

use std::time::Duration;

use aws_durable_execution_sdk as durable;

async fn handler(
    _event: serde_json::Value,
    ctx: durable::DurableContext,
) -> Result<serde_json::Value, durable::BoxError> {
    // try_join_all: both succeed.
    let a = ctx.step(|_| async { Ok(1_i32) }).name("fetch-rates").future();
    let b = ctx.step(|_| async { Ok(2_i32) }).name("fetch-taxes").future();
    let totals: Vec<i32> = ctx.try_join_all([a, b]).name("gather-prices").await?;

    // join_all: every member settles, and the payment fails.
    let good = ctx
        .invoke::<serde_json::Value>("InventoryFunction", serde_json::json!({}))
        .name("check-inventory")
        .future();
    let bad = ctx
        .invoke::<serde_json::Value>("PaymentFunction", serde_json::json!({ "fail": true }))
        .name("charge-payment")
        .future();
    let settled = ctx.join_all([good, bad]).name("settle-checks").await?;

    // select_ok: the first success wins.
    let failing = ctx
        .invoke::<serde_json::Value>("ShippingFunction", serde_json::json!({ "fail": true }))
        .name("quote-shipping")
        .future();
    let working = ctx
        .invoke::<serde_json::Value>("FraudFunction", serde_json::json!({}))
        .name("screen-fraud")
        .future();
    let _first = ctx.select_ok([failing, working]).name("first-answer").await?;

    // tokio::join! over two spawned operations.
    let timer = ctx.wait(Duration::from_secs(2)).name("cool-down").spawn();
    let work = ctx.step(|_| async { Ok(42_i32) }).name("compute-score").spawn();
    let (waited, score) = tokio::join!(timer, work);
    waited?;

    Ok(serde_json::json!({
        "totals": totals,
        "settled": settled.len(),
        "score": score?,
    }))
}

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    durable::init_default_subscriber()?;
    durable::run(handler).await
}
