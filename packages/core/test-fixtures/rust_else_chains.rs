use aws_durable_execution_sdk as durable;

async fn handler(
    event: serde_json::Value,
    ctx: durable::DurableContext,
) -> Result<serde_json::Value, durable::BoxError> {
    let order = ctx
        .step(move |_| async move { Ok(event.clone()) })
        .name("load")
        .await?;

    let screening = ctx.step(|_| async { Ok(true) }).name("screen").await;

    if screening.is_err() {
        ctx.step(|_| async { Ok(true) }).name("refund").await?;
        return Ok(serde_json::json!({ "status": "failed" }));
    }

    // Tier (gold) or {silver}: pick one
    if order["tier"] == "gold" {
        ctx.step(|_| async { Ok(true) }).name("gold-perk").await?;
        if order["total"].as_i64().unwrap_or(0) > 500 {
            ctx.step(|_| async { Ok(true) }).name("gold-bonus").await?;
        } else {
            ctx.step(|_| async { Ok(true) }).name("gold-standard").await?;
        }
    } else if order["tier"] == "silver" {
        ctx.step(|_| async { Ok(true) }).name("silver-perk").await?;
    } else {
        ctx.step(|_| async { Ok(true) }).name("standard").await?;
    }

    if order["gift"].as_bool().unwrap_or(false) {
        println!("gift order");
    } else {
        ctx.step(|_| async { Ok(true) }).name("ship-plain").await?;
    }

    if order["express"].as_bool().unwrap_or(false)
        && order["paid"].as_bool().unwrap_or(false)
    {
        ctx.step(|_| async { Ok(true) }).name("ship-express").await?;
    } else {
        return Ok(serde_json::json!({ "status": "held" }));
    }

    ctx.step(|_| async { Ok(true) }).name("finish").await?;
    Ok(serde_json::json!({
        "status": "ok",
    }))
}

fn main() {
    durable::run(handler);
}
