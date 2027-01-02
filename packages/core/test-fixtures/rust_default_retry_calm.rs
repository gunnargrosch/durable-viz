use aws_durable_execution_sdk as durable;
use durable::{Options, RetryDecision};

// DV-61: a default retry strategy that does not pause leaves the steps unmarked.
async fn handler(_event: serde_json::Value, ctx: durable::DurableContext) -> Result<(), durable::BoxError> {
    ctx.step(|_| async { Ok(1) }).name("inherits").await?;
    Ok(())
}

fn options() -> Result<Options, durable::BoxError> {
    Ok(Options::builder()
        .default_retry_strategy(|_err, attempt| RetryDecision::retry(std::time::Duration::from_secs(1)).with_pause(false))
        .build()?)
}

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    durable::run_with_options(handler, options()?).await
}
