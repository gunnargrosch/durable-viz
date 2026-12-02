use aws_durable_execution_sdk as durable;
use durable::Branch;

async fn inventory_branch(child: durable::DurableContext) -> Result<bool, durable::BoxError> {
    // Reserve (up to 3) units, {if available}
    let reserved = child
        .step(|_| async { Ok(true) })
        .name("reserve-units")
        .await?;
    child
        .step(move |_| async move { Ok(reserved) })
        .name("confirm-units")
        .await
        .map_err(Into::into)
}

async fn handler(
    event: serde_json::Value,
    ctx: durable::DurableContext,
) -> Result<serde_json::Value, durable::BoxError> {
    let order = ctx
        .step(move |_| async move { Ok(event.clone()) })
        .name("load-order")
        .await?;

    // Branches: [stock, risk, audit) all run together {
    let checks = ctx
        .parallel(vec![
            Branch::new("stock", inventory_branch),
            Branch::new("risk", |child| async move {
                child.step(|_| async { Ok(true) }).name("score-risk").await.map_err(Into::into)
            }),
            Branch::new("audit", external::audit_branch),
        ])
        .name("run-checks")
        .max_concurrency(3)
        .await;

    ctx.step(|_| async { Ok(true) }).name("record").await?;
    Ok(order)
}

fn main() {
    durable::run(handler);
}
