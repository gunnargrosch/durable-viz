from aws_durable_execution_sdk_python import DurableContext, durable_execution


@metrics.log_metrics(capture_cold_start_metric=True)
@durable_execution
@logger.inject_lambda_context(
    log_event=True,
    correlation_id_path="requestContext.requestId",
)
@tracer.capture_lambda_handler
def handler(
    event: dict = dict(),
    context: DurableContext = None,
) -> dict[str, str]:
    context.step(lambda _: 1, name="first")
    return context.step(lambda _: 2, name="second")
