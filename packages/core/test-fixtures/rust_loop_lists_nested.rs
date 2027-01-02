use aws_durable_execution_sdk as durable;
use durable::{Branch, BranchSet};

// DV-58: members pushed in a loop that also holds a condition or a loop.
async fn handler(event: Event, ctx: durable::DurableContext) -> Result<String, durable::BoxError> {
    let mut pending = Vec::new();
    for warehouse in &event.warehouses {
        ctx.step(|_| async { Ok(0) }).name("check-stock").await?;
        if warehouse.low {
            pending.push(ctx.step(|_| async { Ok(1) }).name("restock").future());
        }
    }
    ctx.try_join_all(pending).name("restock-all").await?;

    let mut waits = Vec::new();
    for region in &event.regions {
        for zone in &region.zones {
            let timer = ctx.wait(std::time::Duration::from_secs(1)).name("hold").future();
            waits.push(timer);
        }
    }
    ctx.race(waits).name("first-hold").await?;

    let mut branches = Vec::new();
    for shard in &event.shards {
        if shard.active {
            branches.push(Branch::new("per-shard", |c| async move { c.step(|_| async { Ok(3) }).name("compact").await }));
        } else {
            ctx.step(|_| async { Ok(4) }).name("skip-shard").await?;
        }
    }
    ctx.parallel(branches).name("shards").await?;

    ctx.step(|_| async { Ok(5) }).name("finish").await
}

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    durable::run(handler).await
}
