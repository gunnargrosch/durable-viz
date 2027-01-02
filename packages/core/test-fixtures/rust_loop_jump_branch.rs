use aws_durable_execution_sdk as durable;

async fn handler(
    batch: Batch,
    ctx: durable::DurableContext,
) -> Result<String, durable::BoxError> {
    'records: for record in &batch.records {
        if record.deleted {
            ctx.step(|_| async move { Ok(record.id.clone()) }).name("archive").await?;
            continue;
        }

        for part in &record.parts {
            if part.empty {
                continue;
            }
            ctx.step(|_| async move { Ok(part.id.clone()) }).name("upload-part").await?;
        }

        ctx.step(|_| async move { Ok(record.id.clone()) }).name("index").await?;
    }

    ctx.step(|_| async { Ok("done".to_string()) }).name("finish").await
}

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    durable::run(handler).await
}
