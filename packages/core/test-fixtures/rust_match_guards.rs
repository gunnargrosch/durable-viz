use aws_durable_execution_sdk as durable;

async fn handler(event: Event, ctx: durable::DurableContext) -> Result<String, durable::BoxError> {
    let input: Input = match serde_json::from_str(&event.body) {
        Ok(value) => value,
        Err(error) => return Err(error.into()),
    };
    let parsed = match parse(&event) {
        Ok(value) => value,
        Err(_) => return Ok("bad request".to_string()),
    };
    if let Err(e) = validate(&input) {
        return Err(e);
    }
    loop {
        let item = ctx.step(|_| async { Ok(next()) }).name("poll").await?;
        if item.done { break; }
        if item.skip { continue; }
        ctx.step(|_| async { Ok(1) }).name("handle").await?;
    }
    let outcome = match ctx.step(|_| async { Ok(1) }).name("try-charge").await {
        Ok(v) => v,
        Err(_) => {
            ctx.step(|_| async { Ok(0) }).name("refund").await?;
            return Ok("refunded".to_string());
        }
    };
    Ok(format!("{outcome}"))
}

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    durable::run(handler).await
}
