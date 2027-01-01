use aws_durable_execution_sdk as durable;
use durable::builders::RetryStrategyConfig;
use durable::RetryDecision;

async fn handler(
    _event: serde_json::Value,
    ctx: durable::DurableContext,
) -> Result<(), durable::BoxError> {
    ctx.step(|_| async { Ok(1) })
        .name("configured")
        .retry_strategy_config(RetryStrategyConfig::builder().max_attempts(3).build())
        .await?;
    ctx.step(|_| async { Ok(2) })
        .name("pausing-decision")
        .retry_strategy(|_err, attempt| {
            if attempt == 2 { RetryDecision::with_pause() } else { RetryDecision::Stop }
        })
        .await?;
    ctx.wait_for_callback(|_id, _c| async { Ok(()) })
        .name("approval")
        .submitter_on_pause(|_info| async { Ok(()) })
        .await?;
    ctx.step(|_| async { Ok(3) }).name("calm").await?;
    Ok(())
}

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    durable::run(handler).await
}
