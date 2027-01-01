//! Step `on_pause` hook: send a paused execution to an Amazon SQS queue.
//!
//! A step can pause the execution after a failed attempt, here with
//! [`pause_every`]. After the pause, the invocation ends, so no later
//! operation and no code after the step runs until the execution is
//! resumed. The experimental [`on_pause`] hook runs after the SDK paused
//! the execution. This handler uses it to send the execution ARN to an SQS
//! queue that holds paused executions. A consumer of the queue checks the
//! cause, and then calls the Lambda `ResumeDurableExecution` API with the
//! ARN. The next attempt then runs as usual.
//!
//! The hook runs at most once per pause, and the SDK does not checkpoint
//! it. If the invocation crashes or times out while the hook runs, the
//! message can be lost. So use the Amazon `EventBridge`
//! `Durable Execution Status Change` event with status `PAUSED` as a
//! backup signal.
//!
//! The function reads the queue URL from the `PAUSED_QUEUE_URL`
//! environment variable. Its execution role needs `sqs:SendMessage` on the
//! queue, and `lambda:PauseDurableExecution` on its own durable executions.
//!
//! This example fails the step deterministically: attempts 1 to 3 fail, so
//! the execution pauses after attempt 3, and attempt 4, after the resume,
//! succeeds. Real code would fail because a partner service is down.
//!
//! [`pause_every`]: aws_durable_execution_sdk::builders::RetryStrategyConfigBuilder::pause_every
//! [`on_pause`]: aws_durable_execution_sdk::builders::StepBuilder::on_pause

use std::time::Duration;

use aws_durable_execution_sdk as durable;
use durable::builders::RetryStrategyConfig;

/// Calls a partner service that is down for the first three attempts, and
/// sends the execution ARN to the paused queue when the step pauses.
async fn handler(
    sqs: aws_sdk_sqs::Client,
    queue_url: String,
    ctx: durable::DurableContext,
) -> Result<String, durable::BoxError> {
    let result = ctx
        .step(|step_ctx| async move {
            let attempt = step_ctx.attempt();
            if attempt <= 3 {
                return Err(format!("partner unavailable on attempt {attempt}").into());
            }
            Ok(format!("partner answered on attempt {attempt}"))
        })
        .name("call-partner")
        .retry_strategy_config(
            RetryStrategyConfig::builder()
                .max_attempts(10)
                .initial_delay(Duration::from_secs(1))
                .pause_every(3)
                .build(),
        )
        .on_pause(move |info| {
            let sqs = sqs.clone();
            let queue_url = queue_url.clone();
            async move {
                sqs.send_message()
                    .queue_url(queue_url)
                    .message_body(info.durable_execution_arn())
                    .send()
                    .await?;
                Ok(())
            }
        })
        .await?;
    Ok(result)
}

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    durable::init_default_subscriber()?;
    let queue_url = std::env::var("PAUSED_QUEUE_URL")?;
    let config = aws_config::load_defaults(aws_config::BehaviorVersion::latest()).await;
    let sqs = aws_sdk_sqs::Client::new(&config);
    durable::run(move |_event: serde_json::Value, ctx| handler(sqs.clone(), queue_url.clone(), ctx))
        .await
}
