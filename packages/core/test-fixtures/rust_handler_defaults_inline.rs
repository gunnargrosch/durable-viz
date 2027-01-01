use aws_durable_execution_sdk as durable;
use durable::{RetryDecision, StepSemantics};

async fn handler(
    _event: serde_json::Value,
    ctx: durable::DurableContext,
) -> Result<(), durable::BoxError> {
    ctx.step(|_| async { Ok(1) }).name("plain").await?;
    ctx.step(|_| async { Ok(2) })
        .name("explicit-default")
        .semantics(StepSemantics::AtLeastOnce)
        .await?;
    ctx.step(|_| async { Ok(3) })
        .name("explicit-own")
        .semantics(StepSemantics::AtMostOnce)
        .await?;
    ctx.run_in_child_context(|child| async move {
        child.step(|_| async { Ok(4) }).name("nested").await?;
        Ok(())
    })
    .name("child")
    .await?;
    ctx.wait(std::time::Duration::from_secs(1)).name("pause").await?;
    Ok(())
}

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    let options = durable::Options::builder()
        .default_step_semantics(StepSemantics::AtMostOnce)
        .default_retry_strategy_config(RetryStrategyConfig::builder().max_attempts(2).build())
        .build()?;
    durable::run_with_options(handler, options).await
}
