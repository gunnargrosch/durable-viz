use aws_durable_execution_sdk as durable;

async fn handler(
    _event: serde_json::Value,
    ctx: durable::DurableContext,
) -> Result<(), durable::BoxError> {
    ctx.step(|_| async { Ok(()) }).name("most-old").semantics(durable::StepSemantics::AtMostOncePerRetry).await?;
    ctx.step(|_| async { Ok(()) }).name("most-new").semantics(durable::StepSemantics::AtMostOnce).await?;
    ctx.step(|_| async { Ok(()) }).name("async").semantics(durable::StepSemantics::AtLeastOnceAsync).await?;
    ctx.step(|_| async { Ok(()) }).name("least").semantics(durable::StepSemantics::AtLeastOnce).await?;
    Ok(())
}

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    durable::run(handler).await
}
