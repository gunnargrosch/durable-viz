use aws_durable_execution_sdk as durable;
use durable::builders::RetryStrategyConfig;
use durable::{Options, RetryDecision};

// DV-61: the handler's default retry strategy pauses, so the steps that set none can pause.
async fn handler(_event: serde_json::Value, ctx: durable::DurableContext) -> Result<(), durable::BoxError> {
    ctx.step(|_| async { Ok(1) }).name("inherits").await?;
    ctx.step(|_| async { Ok(2) })
        .name("own-calm")
        .retry_strategy(|_err, _attempt| RetryDecision::Stop)
        .await?;
    ctx.step(|_| async { Ok(3) })
        .name("own-pausing")
        .retry_strategy(retry_and_pause)
        .await?;
    ctx.wait_for_callback(|_id, _c| async { Ok(()) }).name("approval").await?;
    ctx.wait_for_callback(|_id, _c| async { Ok(()) })
        .name("own-submitter")
        .submitter_retry(|_err, _attempt| RetryDecision::Stop)
        .await?;
    ctx.with_retry(|child| async move { child.step(|_| async { Ok(4) }).name("in-block").await })
        .name("block")
        .await?;
    Ok(())
}

fn retry_and_pause(_err: &durable::StepError, attempt: u32) -> RetryDecision {
    RetryDecision::retry(std::time::Duration::from_secs(60)).with_pause(attempt == 5)
}

fn options() -> Result<Options, durable::BoxError> {
    let strategy = RetryStrategyConfig::builder().max_attempts(10).pause_every(3).build();
    Ok(Options::builder().default_retry_strategy_config(strategy).build()?)
}

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    durable::run_with_options(handler, options()?).await
}
