from aws_durable_execution_sdk_python.context import DurableContext
from aws_durable_execution_sdk_python.execution import durable_execution


def workflow(event: dict, context: DurableContext) -> str:
    context.step(lambda: event["value"], name="functional-step")
    return "done"


# Wrapped here rather than with @durable_execution(...) on the function.
durable_handler = durable_execution(workflow)


def handler(event: dict, context: object) -> str:
    return durable_handler(event, context)
