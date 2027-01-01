use std::time::Duration;

use aws_durable_execution_sdk as durable;

/// Order fulfillment that uses every combinator form.
async fn handler(event: Order, ctx: durable::DurableContext) -> Result<String, durable::BoxError> {
    ctx.step(|_| async { Ok(()) }).name("validate-order").await?;

    // try_join_all with members held in variables, split over lines by rustfmt.
    let inventory = ctx
        .step(|_| async { Ok(true) })
        .name("check-inventory")
        .future();
    let fraud = ctx.step(|_| async { Ok(false) }).name("fraud-screen").spawn();
    ctx.step(|_| async { Ok(()) }).name("log-checks").await?;
    let checks = ctx.try_join_all([inventory, fraud]).name("run-checks").await?;

    // try_join_all with members written inline and no name on the combinator.
    let quotes = ctx
        .try_join_all(vec![
            ctx.step(|_| async { Ok(10u32) }).name("quote-ground").future(),
            ctx.step(|_| async { Ok(25u32) })
                .name("quote-air")
                .future(),
        ])
        .await?;

    // join_all: every outcome, failures included.
    let email = ctx.step(|_| async { Ok(()) }).name("send-email").future();
    let sms = ctx.step(|_| async { Ok(()) }).name("send-sms").future();
    let push = ctx.step(|_| async { Ok(()) }).name("send-push").future();
    let receipts = ctx.join_all([email, sms, push]).name("notify-customer").await?;

    // select_ok: first carrier that accepts the parcel.
    let primary = ctx.step(|_| async { Ok("acme") }).name("book-acme").future();
    let fallback = ctx.step(|_| async { Ok("globex") }).name("book-globex").future();
    let carrier = ctx
        .select_ok([primary, fallback])
        .name("first-carrier")
        .await?;

    // race: payment against a timeout timer.
    let charge = ctx.step(|_| async { Ok("paid") }).name("charge-card").future();
    let deadline = ctx.wait(Duration::from_secs(30)).name("payment-deadline").future();
    let outcome = ctx.race([charge, deadline]).name("payment-or-timeout").await?;

    // A dynamic list built with map: one branch, run once per item.
    let reservations = event
        .items
        .iter()
        .map(|item| {
            ctx.step(move |_| async move { Ok(item.sku.clone()) })
                .name("reserve-item")
                .future()
        })
        .collect::<Vec<_>>();
    let reserved = ctx.try_join_all(reservations).name("reserve-all").await?;

    // A dynamic list of child contexts, spawned in a second pass.
    let builders: Vec<_> = event
        .items
        .into_iter()
        .map(|item| {
            ctx.run_in_child_context(move |child| async move { fulfill(child, item).await })
                .name("fulfill-item")
        })
        .collect();
    let children: Vec<durable::DurableFuture<String>> = builders
        .into_iter()
        .map(durable::builders::ChildBuilder::spawn)
        .collect();
    let confirmations = ctx.try_join_all(children).name("gather-fulfillments").await?;

    // An inline map over items.
    let audits = ctx
        .join_all(
            event
                .audit_ids
                .iter()
                .map(|id| ctx.step(move |_| async move { Ok(*id) }).name("audit-record").future())
                .collect::<Vec<_>>(),
        )
        .name("audit-all")
        .await?;

    // A spawned timer joined with spawned work.
    let wait = ctx.wait(Duration::from_secs(5)).name("settle-timer").spawn();
    let work = ctx.step(|_| async { Ok(42_i32) }).name("reconcile-ledger").spawn();
    let (timer, ledger) = tokio::join!(wait, work);
    timer?;

    // Not resolvable: a list filled by a loop. The steps stay in the sequence.
    let mut pending = Vec::new();
    for warehouse in &event.warehouses {
        pending.push(ctx.step(|_| async { Ok(()) }).name("restock").future());
    }
    let restocked = ctx.try_join_all(pending).name("restock-all").await?;

    // Mixed: one member resolves, the other is a future from a helper.
    let archive = ctx.step(|_| async { Ok(()) }).name("archive-order").future();
    let mixed = ctx.join_all([archive, start_audit(&ctx)]).name("wrap-up").await?;

    // Awaiting spawned handles one by one is not a combinator.
    let a = ctx.step(|_| async { Ok(1u32) }).name("tally-a").spawn();
    let b = ctx.step(|_| async { Ok(2u32) }).name("tally-b").spawn();
    let total = a.await? + b.await?;

    ctx.step(|_| async { Ok(()) }).name("finish").await?;
    Ok(format!("{checks:?} {quotes:?} {receipts:?} {carrier} {outcome} {total}"))
}

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    durable::init_default_subscriber()?;
    durable::run(handler).await
}
