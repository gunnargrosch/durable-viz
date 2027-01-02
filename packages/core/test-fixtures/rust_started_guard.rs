use aws_durable_execution_sdk as durable;

/// DV-3: a guard between two starts, so the start after it may not run.
async fn handler(event: Order, ctx: durable::DurableContext) -> Result<String, durable::BoxError> {
    let audit = ctx.step(|_| async { Ok(0) }).name("audit").spawn();
    if event.skip {
        return Ok("skipped".into());
    }
    let charge = ctx.step(|_| async { Ok(1) }).name("charge").spawn();
    let reserve = ctx.step(|_| async { Ok(2) }).name("reserve").spawn();
    audit.await?;
    charge.await?;
    reserve.await?;
    Ok("ok".into())
}

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    durable::run(handler).await
}
