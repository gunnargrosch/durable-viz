use aws_durable_execution_sdk as durable;

// DV-52 and DV-55: match arms that continue or break an outer loop by label, in a bare loop.
async fn handler(ev: Event, ctx: durable::DurableContext) -> Result<String, durable::BoxError> {
    'pages: loop {
        'rows: for row in &ev.rows {
            for cell in &row.cells {
                match cell.kind {
                    Kind::Skip => continue 'rows,
                    Kind::Stop => break 'pages,
                    Kind::Retry => {
                        ctx.step(|_| async { Ok(1) }).name("requeue").await?;
                        continue 'pages;
                    }
                    _ => {}
                }
                ctx.step(|_| async { Ok(2) }).name("store-cell").await?;
            }
            ctx.step(|_| async { Ok(3) }).name("store-row").await?;
        }
        if ev.done {
            break;
        }
        ctx.step(|_| async { Ok(4) }).name("next-page").await?;
    }
    ctx.step(|_| async { Ok(5) }).name("finish").await
}

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    durable::run(handler).await
}
