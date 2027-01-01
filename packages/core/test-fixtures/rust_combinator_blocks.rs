use aws_durable_execution_sdk as durable;

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    durable::init_default_subscriber()?;
    durable::run(|ready: bool, ctx: durable::DurableContext| async move {
        // Outer members, combinator matched on its result.
        let charge = ctx.step(|_| async { Ok(1) }).name("charge").future();
        let notify = ctx.step(|_| async { Ok(2) }).name("notify").future();
        match ctx.try_join_all([charge, notify]).name("settle").await {
            Ok(_) => {}
            Err(_) => {
                ctx.step(|_| async { Ok(()) }).name("compensate").await?;
            }
        }

        // Outer members, combinator inside an if.
        let reserve = ctx.step(|_| async { Ok(3) }).name("reserve").future();
        let ship = ctx.step(|_| async { Ok(4) }).name("ship").future();
        if ready {
            let _ = ctx.try_join_all([reserve, ship]).name("fulfil").await?;
        }

        // Shadowed variable: the inner one wins.
        let item = ctx.step(|_| async { Ok(5) }).name("outer-item").future();
        let other = ctx.step(|_| async { Ok(6) }).name("other").future();
        if ready {
            let item = ctx.step(|_| async { Ok(7) }).name("inner-item").future();
            let _ = ctx.join_all([item, other]).name("shadowed").await;
        }

        // Started in a loop, combined after it: stays unresolved.
        for _ in 0..2 {
            let looped = ctx.step(|_| async { Ok(8) }).name("looped").future();
        }
        let _ = ctx.race([looped]).name("after-loop").await;

        // One outer member, one inline.
        let audit = ctx.step(|_| async { Ok(9) }).name("audit").future();
        if ready {
            let _ = ctx
                .join_all([audit, ctx.step(|_| async { Ok(10) }).name("inline").future()])
                .name("mixed")
                .await;
        }
        Ok(())
    })
    .await
}
