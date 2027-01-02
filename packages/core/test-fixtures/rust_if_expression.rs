use aws_durable_execution_sdk as durable;

async fn handler(
    event: OrderEvent,
    ctx: durable::DurableContext,
) -> Result<OrderResult, durable::BoxError> {
    let order_id = if let Some(id) = event.id.clone() {
        id
    } else {
        ctx.step(|_| async { Ok(uuid()) }).name("generate-order-id").await?
    };

    let label = if event.express {
        ctx.step(|_| async { Ok("fast".to_string()) }).name("label-express").await?
    } else {
        "standard".to_string()
    };

    let tier = match event.tier.as_str() {
        "gold" => ctx.step(|_| async { Ok(3) }).name("price-gold").await?,
        "silver" => 2,
        _ => ctx.step(|_| async { Ok(1) }).name("price-default").await?,
    };

    ctx.step(|_| async move { Ok((order_id, label, tier)) }).name("ship").await?;
    Ok(OrderResult::ok())
}

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    durable::run(handler).await
}
