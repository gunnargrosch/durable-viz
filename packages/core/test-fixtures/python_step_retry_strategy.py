from aws_durable_execution_sdk_python import DurableContext, durable_execution
from aws_durable_execution_sdk_python.config import StepConfig
from aws_durable_execution_sdk_python.retries import RetryPresets, create_retry_strategy


@durable_execution
def handler(event: dict, context: DurableContext) -> dict:
    context.step(lambda _: 1, name="preset", config=StepConfig(retry_strategy=RetryPresets.none()))
    context.step(lambda _: 2, name="factory", config=StepConfig(retry_strategy=create_retry_strategy(None)))
    context.step(lambda _: 3, name="inline", config=StepConfig(retry_strategy=lambda error, attempt: None))
    context.step(lambda _: 4, name="none")
    return {}
