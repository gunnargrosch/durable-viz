use aws_durable_execution_sdk as durable;
use durable::Branch;

// DV-52: a labeled jump inside a child context, inside a parallel branch, and one that ends a parallel
// or a combinator.
async fn handler(batch: Batch, ctx: durable::DurableContext) -> Result<String, durable::BoxError> {
    'pages: for page in &batch.pages {
        ctx.step(|_| async move { Ok(1) }).name("open-page").await?;

        for item in &page.items {
            if item.stop {
                break 'pages;
            }
            if item.fan_out {
                ctx.parallel(vec![
                    Branch::new("left", |child| async move {
                        child.step(|_| async { Ok(2) }).name("left-step").await
                    }),
                    Branch::new("right", |child| async move {
                        child.step(|_| async { Ok(3) }).name("right-step").await
                    }),
                ])
                .name("fan-out")
                .await?;
                continue 'pages;
            }
            if item.race {
                let a = ctx.step(|_| async { Ok(4) }).name("first").future();
                let b = ctx.step(|_| async { Ok(5) }).name("second").future();
                ctx.race([a, b]).name("fastest").await?;
                break 'pages;
            }
            ctx.step(|_| async move { Ok(6) }).name("store-item").await?;
        }
    }

    ctx.run_in_child_context(|child| async move {
        'rows: for row in &batch.rows {
            for cell in &row.cells {
                if cell.bad {
                    continue 'rows;
                }
                child.step(|_| async { Ok(7) }).name("clean-cell").await?;
            }
        }
        Ok(())
    })
    .name("clean-up")
    .await?;

    ctx.step(|_| async { Ok("done".to_string()) }).name("finish").await
}

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    durable::run(handler).await
}
