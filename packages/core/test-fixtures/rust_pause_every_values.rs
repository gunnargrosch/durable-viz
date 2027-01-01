use aws_durable_execution_sdk as durable;
use durable::RetryStrategyConfig;

async fn handler(
    event: serde_json::Value,
    ctx: durable::DurableContext,
) -> Result<serde_json::Value, durable::BoxError> {
    ctx.step(|_| async { Ok(1) })
        .name("zero")
        .retry_strategy_config(RetryStrategyConfig::builder().max_attempts(5).pause_every(0).build())
        .await?;
    ctx.step(|_| async { Ok(1) })
        .name("zero-typed")
        .retry_strategy_config(RetryStrategyConfig::builder().max_attempts(5).pause_every(0u32).build())
        .await?;
    ctx.step(|_| async { Ok(1) })
        .name("three")
        .retry_strategy_config(RetryStrategyConfig::builder().max_attempts(5).pause_every(3).build())
        .await?;
    Ok(event)
}

fn main() {
    durable::run(handler);
}
