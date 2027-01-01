use aws_durable_execution_sdk as durable;
use durable::Branch;

async fn handler(
    event: serde_json::Value,
    ctx: durable::DurableContext,
) -> Result<serde_json::Value, durable::BoxError> {
    ctx.parallel(vec![
        Branch::new("left", |child| async move {
            child
                .step(|_| async { Ok(true) })
                .name("pausing")
                .on_pause(|_info| async { Ok(()) })
                .await
                .map_err(Into::into)
        }),
        Branch::new("right", |child| async move {
            child.step(|_| async { Ok(true) }).name("plain").await.map_err(Into::into)
        }),
    ])
    .name("fan-out")
    .await?;
    Ok(event)
}

fn main() {
    durable::run(handler);
}
