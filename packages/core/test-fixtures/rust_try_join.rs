use aws_durable_execution_sdk as durable;

/// DV-39: tokio::try_join! over spawned handles, in the shape of the SDK's coordination examples.
async fn handler(event: Order, ctx: durable::DurableContext) -> Result<String, durable::BoxError> {
    let charge = ctx.step(|_| async { Ok(10_i32) }).name("charge-card").spawn();
    let reserve = ctx.step(|_| async { Ok(true) }).name("reserve-stock").spawn();
    let (charged, reserved) = tokio::try_join!(charge, reserve)?;
    ctx.step(|_| async { Ok(()) }).name("confirm-order").await?;
    Ok(format!("{charged} {reserved}"))
}

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    durable::run(handler).await
}
