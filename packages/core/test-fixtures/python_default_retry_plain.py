from aws_durable_execution_sdk_python import DurableContext, durable_execution
from aws_durable_execution_sdk_python.retries import RetryPresets


@durable_execution(default_retry_strategy=RetryPresets.default())
def handler(event: dict, context: DurableContext) -> dict:
    context.step(lambda _: load(event), name="load")
    return {}
