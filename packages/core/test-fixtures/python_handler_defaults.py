from aws_durable_execution_sdk_python import DurableContext, durable_execution
from aws_durable_execution_sdk_python.config import StepConfig, StepSemantics
from aws_durable_execution_sdk_python.retries import RetryPresets


@durable_execution(default_step_semantics=StepSemantics.AT_LEAST_ONCE_ASYNC, default_retry_strategy=RetryPresets.none())
def handler(event: dict, context: DurableContext) -> dict:
    context.step(lambda _: 1, name="inherits")
    context.step(
        lambda _: 1,
        name="own-semantics",
        config=StepConfig(step_semantics=StepSemantics.AT_MOST_ONCE),
    )
    context.step(
        lambda _: 1,
        name="explicit-default",
        config=StepConfig(step_semantics=StepSemantics.AT_LEAST_ONCE),
    )
    context.run_in_child_context(lambda child: child.step(lambda _: 2, name="in-child"), name="child")
    return {}
