from aws_durable_execution_sdk_python import DurableContext, durable_execution
from aws_durable_execution_sdk_python.config import StepConfig, StepSemantics
from aws_durable_execution_sdk_python.retries import RetryPresets

shared = StepConfig(step_semantics=StepSemantics.AT_LEAST_ONCE)


@durable_execution(default_step_semantics=StepSemantics.AT_MOST_ONCE, default_retry_strategy=RetryPresets.none())
def handler(event: dict, context: DurableContext) -> dict:
    context.step(lambda _: 1, name="inherits")
    context.step(
        lambda _: 1,
        name="own-retry",
        config=StepConfig(retry_strategy=RetryPresets.default()),
    )
    context.step(lambda _: 1, name="config-variable", config=shared)
    return {}
