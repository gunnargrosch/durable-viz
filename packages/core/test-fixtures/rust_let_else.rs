use aws_durable_execution_sdk as durable;

// DV-54 and DV-48: `let ... else { continue }` (or break, or return) is a guard.
async fn handler(batch: Batch, ctx: durable::DurableContext) -> Result<String, durable::BoxError> {
    for record in &batch.records {
        let Some(payload) = record.payload.as_ref() else {
            continue;
        };
        let Ok(id) = payload.parse::<u64>() else { break };
        ctx.step(move |_| async move { Ok(id) }).name("process").await?;
    }

    let Some(first) = batch.records.first() else {
        return Ok("empty".to_string());
    };
    let Some(last) = batch.records.last() else {
        ctx.step(|_| async { Ok(0) }).name("report-empty").await?;
        return Ok("empty".to_string());
    };

    ctx.step(|_| async { Ok("done".to_string()) }).name("finish").await
}

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    durable::run(handler).await
}
