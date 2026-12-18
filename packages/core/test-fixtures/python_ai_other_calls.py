from aws_durable_execution_sdk_python import DurableContext, durable_execution
from aws_durable_execution_sdk_python_extensions.ai import llm

model = llm()


class Cache:
    def check(self, key): ...


cache = Cache()


@durable_execution
def handler(event: dict, context: DurableContext) -> dict:
    # Not durable: the first argument is not the context.
    cache.check(event["key"])
    model.ask(event, "Not the context")
    model.ask(context, "Summarize", event["body"])
    return {}
