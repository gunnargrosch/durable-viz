from aws_durable_execution_sdk_python import DurableContext, durable_execution
from aws_durable_execution_sdk_python.config import StepSemantics


def process(event: dict, context: DurableContext) -> dict:
    context.step(lambda _: 1, name="first")
    return {}


handler = durable_execution(process, default_step_semantics=StepSemantics.AT_MOST_ONCE)
