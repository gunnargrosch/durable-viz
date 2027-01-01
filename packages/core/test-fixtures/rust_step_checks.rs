use std::time::Duration;

use aws_durable_execution_sdk as durable;
use durable::builders::wait_for_condition::WaitDecision;
use durable::RetryDecision;

async fn handler(
    order: Order,
    ctx: durable::DurableContext,
) -> Result<String, durable::BoxError> {
    let should_retry = |err: &durable::BoxError, attempt: u32| {
        if attempt >= 5 {
            return RetryDecision::Stop;
        }
        if err.to_string().contains("bad request") {
            return RetryDecision::Stop;
        }
        RetryDecision::retry_after(Duration::from_secs(attempt as u64))
    };

    let validated = ctx
        .step(|_| async move {
            if order.id.is_empty() {
                return Err("missing id".into());
            }
            if order.total <= 0 {
                return Err("bad total".into());
            }
            Ok(order)
        })
        .name("validate-order")
        .await?;

    let charge = ctx
        .step(|_| async move { charge_card(&validated).await })
        .name("charge")
        .retry_strategy(|err, attempt| {
            if attempt >= 3 {
                return RetryDecision::Stop;
            }
            if err.to_string().contains("bad request") {
                return RetryDecision::Stop;
            }
            RetryDecision::retry_after(Duration::from_secs(attempt as u64))
        })
        .await?;

    ctx.step(|_| async { Ok(true) })
        .name("audit")
        .retry_strategy(should_retry)
        .await?;

    let status = ctx
        .wait_for_condition(
            |_ctx, state: String| async move {
                if state.is_empty() {
                    return Ok("pending".to_string());
                }
                check_status(&charge).await
            },
            "pending".to_string(),
        )
        .name("poll-status")
        .wait_strategy(|state, attempt| {
            if state == "done" {
                return WaitDecision::Stop;
            }
            if attempt > 5 {
                return WaitDecision::Stop;
            }
            WaitDecision::Continue(Duration::from_secs(30))
        })
        .await?;

    if status == "failed" {
        return Ok("failed".to_string());
    }

    ctx.step(|_| async { Ok("shipped".to_string()) }).name("ship").await
}

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    durable::run(handler).await
}
