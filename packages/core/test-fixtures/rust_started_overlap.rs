use aws_durable_execution_sdk as durable;

// DV-50: spans that overlap through another member are one group, and the work that runs while the
// group runs is one more branch.
async fn handler(_event: serde_json::Value, ctx: durable::DurableContext) -> Result<String, durable::BoxError> {
    // a and b are started, a is awaited, c is started, then b and c are awaited.
    let a = ctx.step(|_| async { Ok(1) }).name("a").spawn();
    let b = ctx.step(|_| async { Ok(2) }).name("b").spawn();
    a.await?;
    let c = ctx.step(|_| async { Ok(3) }).name("c").spawn();
    b.await?;
    c.await?;

    // d is awaited before e starts: two operations, no group.
    let d = ctx.step(|_| async { Ok(4) }).name("d").spawn();
    d.await?;
    let e = ctx.step(|_| async { Ok(5) }).name("e").spawn();
    e.await?;

    // Two steps run between the starts and the awaits.
    let f = ctx.step(|_| async { Ok(6) }).name("f").spawn();
    ctx.step(|_| async { Ok(7) }).name("between-1").await?;
    let g = ctx.step(|_| async { Ok(8) }).name("g").spawn();
    ctx.step(|_| async { Ok(9) }).name("between-2").await?;
    f.await?;
    g.await?;

    // A condition after the starts stays after the group.
    let h = ctx.step(|_| async { Ok(10) }).name("h").spawn();
    let i = ctx.step(|_| async { Ok(11) }).name("i").spawn();
    if h_ready() {
        ctx.step(|_| async { Ok(12) }).name("optional").await?;
    }
    h.await?;
    i.await?;

    ctx.step(|_| async { Ok(13) }).name("finish").await
}

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    durable::run(handler).await
}
