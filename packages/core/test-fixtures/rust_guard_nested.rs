use aws_durable_execution_sdk as durable;

async fn handler(
    event: serde_json::Value,
    ctx: durable::DurableContext,
) -> Result<serde_json::Value, durable::BoxError> {
    ctx.step(|_| async { Ok(true) }).name("load").await?;

    if event["premium"].as_bool().unwrap_or(false) {
        ctx.step(|_| async { Ok(true) }).name("premium").await?;
        if event["blocked"].as_bool().unwrap_or(false) {
            return Ok(serde_json::json!({"status": "blocked"}));
        }
    }

    ctx.step(|_| async { Ok(true) }).name("finish").await?;
    Ok(serde_json::json!({"status": "ok"}))
}

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    durable::run(handler).await
}
