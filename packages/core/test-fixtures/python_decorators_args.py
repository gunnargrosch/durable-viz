from aws_durable_execution_sdk_python import DurableContext, durable_execution


@durable_execution(
    default_step_semantics=StepSemantics.AT_MOST_ONCE_PER_RETRY,
)
@metrics.log_metrics(
    capture_cold_start_metric=True,
    namespace="pay(ments)",
)
async def handler(event, context: DurableContext):
    context.step(lambda _: 1, name="only")
