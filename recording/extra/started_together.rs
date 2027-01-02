//! Recording-only handler: operations started together and awaited one at a time, which
//! none of the examples have. With "fail" set, the started step fails. Not part of ../examples.

use std::time::Duration;

use aws_durable_execution_sdk as durable;

async fn handler(
    event: serde_json::Value,
    ctx: durable::DurableContext,
) -> Result<serde_json::Value, durable::BoxError> {
    let fail = event["fail"].as_bool().unwrap_or(false);

    // A step, a wait and a child context start one after another, before any of them is awaited.
    let charge = ctx
        .step(move |_| async move {
            if fail {
                return Err::<i32, durable::BoxError>("card declined".into());
            }
            Ok(1_i32)
        })
        .name("charge-card")
        .retry_strategy(|_err, _attempt| durable::RetryDecision::Stop)
        .spawn();
    let cool_down = ctx.wait(Duration::from_secs(3)).name("cool-down").spawn();
    let inventory = ctx
        .run_in_child_context(|child| async move {
            let reserved = child.step(|_| async { Ok(3_i32) }).name("reserve-items").await?;
            Ok(reserved)
        })
        .name("inventory")
        .spawn();

    cool_down.await?;
    let reserved = inventory.await?;
    let charged = charge.await?;

    let shipped = ctx
        .step(move |_| async move { Ok(charged + reserved) })
        .name("ship")
        .await?;
    Ok(serde_json::json!({ "shipped": shipped }))
}

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    durable::init_default_subscriber()?;
    durable::run(handler).await
}
