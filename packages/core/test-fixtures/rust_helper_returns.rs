use aws_durable_execution_sdk as durable;

// DV-56: an early `return` in a followed helper ends the helper, and the run goes on after the call.
async fn handler(order: Order, ctx: durable::DurableContext) -> Result<String, durable::BoxError> {
    ctx.step(|_| async { Ok(1) }).name("validate").await?;
    settle(&ctx, &order).await?;
    if order.express {
        notify(&ctx).await?;
    }
    archive(&ctx, &order).await?;
    ctx.step(|_| async { Ok(2) }).name("finish").await
}

async fn settle(c: &durable::DurableContext, order: &Order) -> Result<(), durable::BoxError> {
    c.step(|_| async { Ok(10) }).name("reserve").await?;
    if order.prepaid {
        return Ok(());
    }
    if order.on_account {
        c.step(|_| async { Ok(11) }).name("invoice").await?;
        return Ok(());
    }
    c.step(|_| async { Ok(12) }).name("capture").await?;
    c.step(|_| async { Ok(13) }).name("receipt").await?;
    Ok(())
}

async fn notify(c: &durable::DurableContext) -> Result<(), durable::BoxError> {
    c.step(|_| async { Ok(20) }).name("email").await?;
    if QUIET {
        return Ok(());
    }
    Ok(())
}

async fn archive(c: &durable::DurableContext, order: &Order) -> Result<(), durable::BoxError> {
    let Some(address) = order.address.as_ref() else {
        return Ok(());
    };
    c.step(move |_| async move { Ok(address.len()) }).name("store").await?;
    Ok(())
}

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    durable::run(handler).await
}
