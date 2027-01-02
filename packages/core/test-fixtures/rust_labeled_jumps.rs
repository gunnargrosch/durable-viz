use aws_durable_execution_sdk as durable;

// DV-52: `continue 'outer` and `break 'outer` leave the inner loop too.
async fn handler(batch: Batch, ctx: durable::DurableContext) -> Result<String, durable::BoxError> {
    'records: for record in &batch.records {
        ctx.step(|_| async move { Ok(record.id.clone()) }).name("open-record").await?;

        for part in &record.parts {
            if part.corrupt {
                continue 'records;
            }
            if part.last {
                break 'records;
            }
            if part.flagged {
                ctx.step(|_| async move { Ok(part.id.clone()) }).name("report-part").await?;
                continue 'records;
            }
            ctx.step(|_| async move { Ok(part.id.clone()) }).name("upload-part").await?;
        }

        ctx.step(|_| async move { Ok(record.id.clone()) }).name("close-record").await?;
    }

    ctx.step(|_| async { Ok("done".to_string()) }).name("finish").await
}

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    durable::run(handler).await
}
