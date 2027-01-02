use aws_durable_execution_sdk as durable;
use durable::{Branch, BranchSet};

// DV-52: a labeled jump that ends a parallel node or a combinator.
async fn handler(batch: Batch, ctx: durable::DurableContext) -> Result<String, durable::BoxError> {
    'records: for record in &batch.records {
        for part in &record.parts {
            if part.fast {
                let left = ctx.step(|_| async { Ok(1) }).name("scan-left").future();
                let right = ctx.step(|_| async { Ok(2) }).name("scan-right").future();
                ctx.try_join_all(vec![left, right]).name("scan-both").await?;
                continue 'records;
            }
            if part.slow {
                let mut set = BranchSet::new();
                set.add("deep", |c| async move { c.step(|_| async { Ok(3) }).name("scan-deep").await });
                set.add("wide", |c| async move { c.step(|_| async { Ok(4) }).name("scan-wide").await });
                ctx.parallel_mixed(set).name("scan-slow").await?;
                break 'records;
            }
            ctx.step(|_| async { Ok(5) }).name("store-part").await?;
        }
        ctx.step(|_| async { Ok(6) }).name("close-record").await?;
    }
    ctx.step(|_| async { Ok(7) }).name("finish").await
}

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    durable::run(handler).await
}
