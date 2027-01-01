use aws_durable_execution_sdk as durable;

async fn handler(
    event: OrderEvent,
    ctx: durable::DurableContext,
) -> Result<OrderResult, durable::BoxError> {
    let compensate = || async {
        ctx.step(|_| async { Ok(true) }).name("release-inventory").await
    };

    ctx.step(|_| async { Ok(true) }).name("reserve").await?;

    if let Err(error) = ctx.step(|_| async { Ok(true) }).name("charge").await {
        compensate().await?;
        return Err(error);
    }

    let approval = ctx
        .wait_for_callback(|_id, _c| async { Ok(()) })
        .name("await-approval")
        .await;
    match approval {
        Ok(decision) if decision == "approved" => {
            ctx.step(|_| async { Ok(true) }).name("ship").await?;
        }
        Ok(_) => {
            ctx.step(|_| async { Ok(true) }).name("refund").await?;
            return Ok(OrderResult::rejected());
        }
        Err(_) => {
            ctx.step(|_| async { Ok(true) }).name("escalate").await?;
        }
    }

    ctx.step(|_| async { Ok(true) }).name("close").await?;
    Ok(OrderResult::ok())
}

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    durable::run(handler).await
}
