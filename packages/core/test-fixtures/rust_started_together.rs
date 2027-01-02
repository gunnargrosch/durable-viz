use std::time::Duration;

use aws_durable_execution_sdk as durable;

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    durable::init_default_subscriber()?;
    durable::run(|_event: serde_json::Value, ctx: durable::DurableContext| async move {
        ctx.step(|_| async { Ok(0) }).name("prepare").await?;

        // Two child contexts started, then awaited one at a time.
        let payment = ctx
            .run_in_child_context(|child| async move {
                child.step(|_| async { Ok(1) }).name("charge-card").await
            })
            .name("payment-workflow")
            .spawn();
        let inventory = ctx
            .run_in_child_context(|child| async move {
                child.step(|_| async { Ok(2) }).name("reserve-stock").await
            })
            .name("inventory-workflow")
            .spawn();
        payment.await?;
        inventory.await?;

        // Three operations of mixed kinds.
        let quote = ctx.step(|_| async { Ok(3) }).name("fetch-quote").spawn();
        let timer = ctx.wait(Duration::from_secs(5)).name("cool-down").spawn();
        let score = ctx
            .invoke::<serde_json::Value>("risk-scorer", serde_json::json!({}))
            .name("score-risk")
            .spawn();
        let quote = quote.await?;
        timer.await?;
        let score = score.await?;

        // Started early, then a step before its await: one started operation and the work in between, side by side (DV-68).
        let audit = ctx.step(|_| async { Ok(4) }).name("audit").spawn();
        ctx.step(|_| async { Ok(5) }).name("record").await?;
        audit.await?;

        // Three started, two passed to a combinator: the combinator keeps them. The third is awaited after the combinator, so the combinator is work in between: `extra` and `join!` are a group.
        let left = ctx.step(|_| async { Ok(6) }).name("left").spawn();
        let right = ctx.step(|_| async { Ok(7) }).name("right").spawn();
        let extra = ctx.step(|_| async { Ok(8) }).name("extra").spawn();
        let (l, r) = tokio::join!(left, right);
        extra.await?;

        // An operation between the starts and the awaits is one more branch of the group.
        let ship = ctx.step(|_| async { Ok(9) }).name("ship").spawn();
        let notify = ctx.step(|_| async { Ok(10) }).name("notify").spawn();
        ctx.step(|_| async { Ok(11) }).name("meanwhile").await?;
        ship.await?;
        notify.await?;

        // A started-together group inside a child context.
        ctx.run_in_child_context(|child| async move {
            let first = child.step(|_| async { Ok(12) }).name("inner-a").spawn();
            let second = child.step(|_| async { Ok(13) }).name("inner-b").spawn();
            first.await?;
            second.await
        })
        .name("fulfil")
        .await?;

        // Awaited inside a branch: left as it is.
        let maybe = ctx.step(|_| async { Ok(14) }).name("maybe-a").spawn();
        let other = ctx.step(|_| async { Ok(15) }).name("maybe-b").spawn();
        if quote > 0 {
            maybe.await?;
        }
        other.await?;

        ctx.step(|_| async { Ok(16) }).name("finish").await?;
        Ok(())
    })
    .await
}
