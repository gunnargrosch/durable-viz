use aws_durable_execution_sdk as durable;

// DV-48 and DV-54: a branch that ends with return or continue after an if or a loop with durable
// work, and an else that only continues.
async fn handler(batch: Batch, ctx: durable::DurableContext) -> Result<String, durable::BoxError> {
    for record in &batch.records {
        if record.kind == "skip" {
            if record.audited {
                ctx.step(|_| async move { Ok(1) }).name("audit-skipped").await?;
            }
            continue;
        }

        if record.ready {
            ctx.step(|_| async move { Ok(2) }).name("process").await?;
        } else {
            continue;
        }

        ctx.step(|_| async move { Ok(3) }).name("index").await?;
    }

    if batch.dry_run {
        for row in &batch.rows {
            ctx.step(|_| async move { Ok(4) }).name("preview").await?;
        }
        return Ok("preview".to_string());
    }

    if batch.partial {
        if batch.notify {
            ctx.step(|_| async move { Ok(5) }).name("notify").await?;
        }
        return Ok("partial".to_string());
    }

    ctx.step(|_| async { Ok("done".to_string()) }).name("finish").await
}

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    durable::run(handler).await
}
