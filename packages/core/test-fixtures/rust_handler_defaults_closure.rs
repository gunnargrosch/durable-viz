use aws_durable_execution_sdk as durable;
use durable::StepSemantics;

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    durable::run_with_options(
        |_event: serde_json::Value, ctx: durable::DurableContext| async move {
            ctx.step(|_| async { Ok(1) }).name("only").await?;
            Ok(())
        },
        durable::Options::builder()
            .default_step_semantics(durable::StepSemantics::AtLeastOnceAsync)
            .build()?,
    )
    .await
}
