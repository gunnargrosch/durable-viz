use aws_durable_execution_sdk as durable;

// DV-56: a `return` nested in a followed helper (in an inner if, a match arm or a loop) leaves the helper.
// An `Err` return ends the run when the call uses `?`, and leaves the helper when it does not.
async fn handler(order: Order, ctx: durable::DurableContext) -> Result<String, durable::BoxError> {
    ctx.step(|_| async { Ok(1) }).name("validate").await?;
    settle(&ctx, &order).await?;
    let audited = audit(&ctx, &order).await;
    pick(&ctx, &order).await?;
    ctx.step(|_| async { Ok(2) }).name("finish").await
}

async fn settle(c: &durable::DurableContext, order: &Order) -> Result<(), durable::BoxError> {
    c.step(|_| async { Ok(10) }).name("reserve").await?;
    if order.express {
        c.step(|_| async { Ok(11) }).name("rush").await?;
        if order.blocked {
            c.step(|_| async { Ok(12) }).name("release").await?;
            return Ok(());
        }
        if order.cancelled {
            return Ok(());
        }
        c.step(|_| async { Ok(13) }).name("dispatch").await?;
    }
    if order.invalid {
        return Err(Error::Invalid);
    }
    c.step(|_| async { Ok(14) }).name("capture").await?;
    Ok(())
}

async fn audit(c: &durable::DurableContext, order: &Order) -> Result<(), durable::BoxError> {
    c.step(|_| async { Ok(20) }).name("log").await?;
    if order.flagged {
        c.step(|_| async { Ok(21) }).name("escalate").await?;
        if order.frozen {
            bail!("frozen");
        }
        c.step(|_| async { Ok(22) }).name("review").await?;
    }
    c.step(|_| async { Ok(23) }).name("close").await?;
    Ok(())
}

async fn pick(c: &durable::DurableContext, order: &Order) -> Result<(), durable::BoxError> {
    match order.kind {
        Kind::Gift => {
            c.step(|_| async { Ok(30) }).name("wrap").await?;
            return Ok(());
        }
        Kind::Bulk => return Ok(()),
        _ => {}
    }
    c.step(|_| async { Ok(31) }).name("ship").await?;
    Ok(())
}

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    durable::run(handler).await
}
