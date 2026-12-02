use aws_durable_execution_sdk as durable;

async fn double_item(child: durable::DurableContext, item: u32, _idx: usize) -> Result<u32, durable::BoxError> {
    child
        .step(move |_| async move { Ok(item * 2) })
        .name("double")
        .await
        .map_err(Into::into)
}

async fn handler(
    event: serde_json::Value,
    ctx: durable::DurableContext,
) -> Result<serde_json::Value, durable::BoxError> {
    let items = ctx
        .step(|_| async { Ok(vec![1u32, 2, 3]) })
        .name("plan")
        .await?;

    let doubled = ctx
        .map(items.clone(), |child, item: u32, _idx| async move {
            child
                .step(move |_| async move { Ok(item + 1) })
                .name("increment")
                .await
                .map_err(Into::into)
        })
        .name("increment-items")
        .await?;

    let named = ctx
        .map(items, double_item)
        .name("double-items")
        .await?;

    ctx.step(|_| async { Ok(true) }).name("finish").await?;
    Ok(serde_json::json!({"status": "ok"}))
}

fn main() {
    durable::run(handler);
}
