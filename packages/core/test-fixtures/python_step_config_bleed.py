from aws_durable_execution_sdk_python import DurableContext, durable_execution
from aws_durable_execution_sdk_python.config import StepConfig, StepSemantics


@durable_execution
def handler(event: dict, context: DurableContext) -> dict:
    context.step(lambda _: 1, name="plain")
    context.step(
        lambda _: 2,
        name="at-most-once",
        config=StepConfig(step_semantics=StepSemantics.AT_MOST_ONCE),
    )
    return {}
