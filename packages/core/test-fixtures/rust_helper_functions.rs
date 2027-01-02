use std::time::Duration;

use aws_durable_execution_sdk as durable;

// DV-56: async fn helpers that take the durable context are drawn where they are called, and so are
// the match arms that call them.
async fn handler(order: Order, ctx: durable::DurableContext) -> Result<String, durable::BoxError> {
    ctx.step(|_| async { Ok(1) }).name("validate").await?;
    let payment = charge(&ctx, &order).await?;

    match order.kind {
        Kind::Physical => {
            ship(&ctx, &order).await?;
        }
        Kind::Digital => deliver(&ctx, &order).await?,
        Kind::Gift => {
            ctx.step(|_| async { Ok(2) }).name("wrap").await?;
            ship(&ctx, &order).await?;
        }
        Kind::Free => {}
    }

    audit(&ctx).await?;
    ctx.step(|_| async { Ok(3) }).name("finish").await
}

async fn charge(c: &durable::DurableContext, order: &Order) -> Result<String, durable::BoxError> {
    c.step(|_| async { Ok(10) }).name("reserve").await?;
    if order.prepaid {
        return Ok("prepaid".to_string());
    }
    c.step(|_| async { Ok(11) }).name("capture").await?;
    Ok("paid".to_string())
}

async fn ship(c: &durable::DurableContext, order: &Order) -> Result<(), durable::BoxError> {
    c.step(|_| async { Ok(20) }).name("pack").await?;
    c.wait(Duration::from_secs(60)).name("pickup-window").await?;
    Ok(())
}

async fn deliver(c: &durable::DurableContext, order: &Order) -> Result<(), durable::BoxError> {
    c.step(|_| async { Ok(30) }).name("send-link").await?;
    Ok(())
}

async fn audit(ctx: &durable::DurableContext) -> Result<(), durable::BoxError> {
    ctx.step(|_| async { Ok(40) }).name("record").await?;
    audit(ctx).await
}

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    durable::run(handler).await
}
