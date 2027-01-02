use aws_durable_execution_sdk as durable;

// DV-56: returns inside loops of a followed helper, a helper called in a loop, and a helper that calls a helper.
async fn handler(orders: Vec<Order>, ctx: durable::DurableContext) -> Result<(), durable::BoxError> {
    for order in &orders {
        find(&ctx, order).await?;
        ctx.step(|_| async { Ok(1) }).name("mark").await?;
    }
    outer(&ctx).await?;
    ctx.step(|_| async { Ok(2) }).name("done").await?;
    Ok(())
}

async fn find(c: &durable::DurableContext, order: &Order) -> Result<(), durable::BoxError> {
    c.step(|_| async { Ok(10) }).name("load").await?;
    for line in &order.lines {
        c.step(|_| async { Ok(11) }).name("check").await?;
        if line.missing {
            c.step(|_| async { Ok(12) }).name("backorder").await?;
            return Ok(());
        }
        c.step(|_| async { Ok(14) }).name("tally").await?;
    }
    c.step(|_| async { Ok(13) }).name("pack").await?;
    Ok(())
}

async fn outer(c: &durable::DurableContext) -> Result<(), durable::BoxError> {
    c.step(|_| async { Ok(20) }).name("begin").await?;
    inner(c).await?;
    c.step(|_| async { Ok(21) }).name("commit").await?;
    Ok(())
}

async fn inner(c: &durable::DurableContext) -> Result<(), durable::BoxError> {
    if QUIET {
        c.step(|_| async { Ok(30) }).name("note").await?;
        if SKIP {
            return Ok(());
        }
        c.step(|_| async { Ok(31) }).name("flush").await?;
    }
    c.step(|_| async { Ok(32) }).name("seal").await?;
    Ok(())
}

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    durable::run(handler).await
}
