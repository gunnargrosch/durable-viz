use aws_durable_execution_sdk as durable;

async fn handler(
    batch: Batch,
    ctx: durable::DurableContext,
) -> Result<String, durable::BoxError> {
    for record in &batch.records {
        let validation = ctx
            .step(|_| async move { Ok(check(record)) })
            .name("validate")
            .await?;

        if validation.skip {
            continue;
        }

        ctx.step(|_| async move { Ok(record.id.clone()) }).name("enrich").await?;
        ctx.step(|_| async move { Ok(record.id.clone()) }).name("notify").await?;
    }

    for i in 0..batch.pages {
        let page = ctx.step(|_| async move { Ok(fetch(i)) }).name("fetch-page").await?;
        if page.is_last {
            break;
        }
        ctx.step(|_| async move { Ok(1) }).name("store-page").await?;
    }

    Ok("done".to_string())
}

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    durable::run(handler).await
}
