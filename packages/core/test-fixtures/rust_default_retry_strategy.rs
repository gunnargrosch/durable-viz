//! Handler-level default retry strategy: retries are opt-in.
//!
//! [`default_retry_strategy`] sets the retry strategy of every step that
//! does not set its own. Here it is [`RetryDecision::Stop`], so a step
//! fails on its first error. One step sets its own strategy and retries
//! once. A step's own strategy always wins.
//!
//! [`default_retry_strategy`]: aws_durable_execution_sdk::OptionsBuilder::default_retry_strategy

use std::time::Duration;

use aws_durable_execution_sdk as durable;
use durable::RetryDecision;
use serde::{Deserialize, Serialize};

/// Handler output.
#[derive(Debug, Serialize, Deserialize)]
struct Output {
    /// What the step without a strategy did.
    default_failure: String,
    /// The attempt on which the step with its own strategy succeeded.
    attempts: u32,
}

/// Fails one step at once, then retries another once.
async fn handler(
    _event: serde_json::Value,
    ctx: durable::DurableContext,
) -> Result<Output, durable::BoxError> {
    let default_failure = match ctx
        .step(|_| async { Err::<(), durable::BoxError>("failed attempt 1".into()) })
        .name("no-retry-by-default")
        .await
    {
        Ok(()) => "unexpected-success".to_owned(),
        Err(_) => "failed-without-retry".to_owned(),
    };

    let attempts = ctx
        .step(|step_ctx| async move {
            if step_ctx.attempt() == 1 {
                Err::<u32, durable::BoxError>("try again".into())
            } else {
                Ok(step_ctx.attempt())
            }
        })
        .name("retry-override")
        .retry_strategy(|_err, attempt| {
            if attempt >= 2 {
                RetryDecision::Stop
            } else {
                RetryDecision::retry(Duration::from_secs(1))
            }
        })
        .await?;

    Ok(Output {
        default_failure,
        attempts,
    })
}

/// The options of this function: no retries unless a step opts in.
fn options() -> Result<durable::Options, durable::BoxError> {
    Ok(durable::Options::builder()
        .default_retry_strategy(|_err, _attempt| RetryDecision::Stop)
        .build()?)
}

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    durable::init_default_subscriber()?;
    durable::run_with_options(handler, options()?).await
}

#[cfg(test)]
mod tests {
    use aws_durable_execution_sdk::test_util::LocalRunner;

    /// The default fails the first step at once. The second step retries
    /// with its own strategy and succeeds on attempt 2.
    #[tokio::test]
    async fn default_retry_strategy_applies_and_a_step_opts_in()
    -> Result<(), aws_durable_execution_sdk::BoxError> {
        let result = LocalRunner::new()
            .options(super::options()?)
            .run(super::handler, serde_json::Value::Null)
            .await?;
        assert!(result.is_success());
        let output = result.output().ok_or("no output")?;
        assert_eq!(output.default_failure, "failed-without-retry");
        assert_eq!(output.attempts, 2);
        let default_step = result
            .operation("no-retry-by-default")
            .ok_or("no default step")?;
        assert!(default_step.failed());
        let override_step = result
            .operation("retry-override")
            .ok_or("no override step")?;
        assert!(override_step.succeeded());
        assert_eq!(override_step.result_json::<u32>()?, Some(2));
        Ok(())
    }
}
