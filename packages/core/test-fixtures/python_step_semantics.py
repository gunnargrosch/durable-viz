from aws_durable_execution_sdk_python import DurableContext, durable_execution
from aws_durable_execution_sdk_python.config import StepConfig, StepSemantics


@durable_execution(default_step_semantics=StepSemantics.AT_LEAST_ONCE)
def handler(event: dict, context: DurableContext) -> dict:
    context.step(lambda _: 1, name="most-old", config=StepConfig(step_semantics=StepSemantics.AT_MOST_ONCE_PER_RETRY))
    context.step(lambda _: 1, name="most-new", config=StepConfig(step_semantics=StepSemantics.AT_MOST_ONCE))
    context.step(lambda _: 1, name="async", config=StepConfig(step_semantics=StepSemantics.AT_LEAST_ONCE_ASYNC))
    context.step(lambda _: 1, name="least", config=StepConfig(step_semantics=StepSemantics.AT_LEAST_ONCE))
    return {}
