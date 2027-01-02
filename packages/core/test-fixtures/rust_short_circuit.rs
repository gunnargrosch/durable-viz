use aws_durable_execution_sdk as durable;

// DV-53: an operation on the right of && or || runs only sometimes.
async fn handler(event: Event, ctx: durable::DurableContext) -> Result<String, durable::BoxError> {
    ctx.step(|_| async { Ok(1) }).name("start").await?;

    let approved = event.auto_approve && ctx.step(|_| async { Ok(true) }).name("check-policy").await?;
    let cached = event.cached.is_some() || ctx.step(|_| async { Ok(true) }).name("fetch-fresh").await?;

    if event.vip && ctx.step(|_| async { Ok(true) }).name("check-vip").await? {
        ctx.step(|_| async { Ok(2) }).name("perk").await?;
    }

    // A closure with no parameters is not an `||`, and a reference is not an `&&`.
    let compensate = || async { Ok(()) };
    let total = ctx.step(|_| async { Ok(3) }).name("total").await?;
    let bigger = &&total > &&10;

    ctx.step(|_| async { Ok(4) }).name("finish").await
}

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    durable::run(handler).await
}
