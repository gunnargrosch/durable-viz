use aws_durable_execution_sdk as durable;

async fn handler(
    event: serde_json::Value,
    ctx: durable::DurableContext,
) -> Result<serde_json::Value, durable::BoxError> {
    ctx.step(|_| async { Ok(true) }).name("load").await?;

    if event["vip"].as_bool().unwrap_or(false) {
        ctx.step(|_| async { Ok(true) }).name("vip").await?;
    } else {
        ctx.step(|_| async { Ok(true) }).name("reject").await?;
        return Ok(serde_json::json!({"status": "rejected"}));
    }

    if event["urgent"].as_bool().unwrap_or(false) {
        ctx.step(|_| async { Ok(true) }).name("rush").await?;
    } else {
        return Ok(serde_json::json!({"status": "skipped"}));
    }

    ctx.step(|_| async { Ok(true) }).name("finish").await?;
    Ok(serde_json::json!({"status": "ok"}))
}

fn main() {
    durable::run(handler);
}
