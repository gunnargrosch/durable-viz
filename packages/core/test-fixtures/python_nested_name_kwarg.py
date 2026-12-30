from aws_durable_execution_sdk_python import DurableContext, durable_execution


def record(name: str) -> None: ...


@durable_execution
def handler(event: dict, context: DurableContext) -> dict:
    context.step(
        lambda _: record(name="inner"),
        name="outer",
    )
    context.step(lambda _: record(name="inner"))
    for i in range(3):
        context.step(lambda _: 1, name="a-" + str(i))
        context.step(lambda _: 1, name="x" if i else "y")
        context.step(lambda _: 1, name="lit" "eral")
        context.step(lambda _: 1, name=f"item-{i}")
        context.step(lambda _: 1, name="it\"s")
    return {}
