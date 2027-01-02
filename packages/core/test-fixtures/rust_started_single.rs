use aws_durable_execution_sdk as durable;

/// DV-68: one start. With work before its await it is drawn side by side with that work; with nothing
/// before its await, or only work after a condition, it stays a plain node.
async fn handler(event: Order, ctx: durable::DurableContext) -> Result<String, durable::BoxError> {
    // Nothing between the start and its await: a plain node.
    let only = ctx.step(|_| async { Ok(0) }).name("only").spawn();
    only.await?;

    // The work comes after a condition, so it doesn't run with the start.
    let early = ctx.step(|_| async { Ok(1) }).name("early").spawn();
    if event.rush {
        ctx.step(|_| async { Ok(2) }).name("in-if").await?;
    }
    ctx.step(|_| async { Ok(3) }).name("late").await?;
    early.await?;

    // The work before the condition runs with the start; the condition stays after the group.
    let slow = ctx.step(|_| async { Ok(4) }).name("slow").spawn();
    ctx.step(|_| async { Ok(5) }).name("before").await?;
    if event.rush {
        ctx.step(|_| async { Ok(6) }).name("after-if").await?;
    }
    slow.await?;
    Ok("ok".into())
}

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    durable::run(handler).await
}
