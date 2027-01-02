use aws_durable_execution_sdk as durable;
use futures::{stream, StreamExt};

// DV-62: a loop on one line, a loop with a header over several lines, and for_each calls.
async fn handler(event: Event, ctx: durable::DurableContext) -> Result<String, durable::BoxError> {
    for item in &event.items { ctx.step(|_| async { Ok(1) }).name("one-line").await?; }

    for item in event
        .items
        .iter()
        .filter(|item| item.active)
    {
        ctx.step(|_| async { Ok(2) }).name("filtered").await?;
    }

    stream::iter(&event.items)
        .for_each(|entry| async move {
            ctx.step(|_| async { Ok(3) }).name("each").await.ok();
        })
        .await;

    stream::iter(event.jobs.iter())
        .for_each_concurrent(4, |job| async move {
            if job.skip {
                return;
            }
            ctx.step(|_| async { Ok(4) }).name("each-concurrent").await.ok();
        })
        .await;

    ctx.step(|_| async { Ok(5) }).name("finish").await
}

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    durable::run(handler).await
}
