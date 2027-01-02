use aws_durable_execution_sdk as durable;
use durable::{Branch, BranchSet};

// DV-58: branches and combinator members added in a loop stand for one branch per item.
async fn handler(event: Event, ctx: durable::DurableContext) -> Result<String, durable::BoxError> {
    let mut pending = Vec::new();
    for warehouse in &event.warehouses {
        pending.push(ctx.step(|_| async { Ok(()) }).name("restock").future());
    }
    ctx.try_join_all(pending).name("restock-all").await?;

    let mut waits = Vec::new();
    for delay in &event.delays {
        let timer = ctx.wait(std::time::Duration::from_secs(1)).name("hold").future();
        waits.push(timer);
    }
    ctx.race(waits).name("first-hold").await?;

    let mut set = BranchSet::new();
    for region in &event.regions {
        set.add("per-region", |c| async move { c.step(|_| async { Ok(1) }).name("sync-region").await });
    }
    set.add("summary", |c| async move { c.step(|_| async { Ok(2) }).name("summarize").await });
    ctx.parallel_mixed(set).name("regions").await?;

    let mut branches = Vec::new();
    for shard in &event.shards {
        branches.push(Branch::new("per-shard", |c| async move { c.step(|_| async { Ok(3) }).name("compact").await }));
    }
    ctx.parallel(branches).name("shards").await?;

    ctx.step(|_| async { Ok(4) }).name("finish").await
}

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    durable::run(handler).await
}
