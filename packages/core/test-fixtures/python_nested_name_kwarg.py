from aws_durable_execution_sdk_python import DurableContext, durable_execution


def record(name: str) -> None: ...


@durable_execution
def handler(event: dict, context: DurableContext) -> dict:
    context.step(
        lambda _: record(name="inner"),
        name="outer",
    )
    context.step(lambda _: record(name="inner"))
    return {}
