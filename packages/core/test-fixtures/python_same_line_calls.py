from aws_durable_execution_sdk_python import DurableContext, durable_execution


@durable_execution
def handler(event: dict, context: DurableContext) -> dict:
    a, b = context.step(lambda _: 1, name="a"), context.step(lambda _: 2, name="b")
    total = context.step(lambda _: 3, name="c") + context.step(lambda _: 4, name="d")
    context.step(lambda _: 5, name="e"); context.step(lambda _: 6, name="f")
    pair = (context.step(lambda _: 7, name="g"), context.wait(Duration.from_seconds(5), name="h"))
    for item in event["items"]:
        x, y = context.step(lambda _: 8, name="i"), context.step(lambda _: 9, name="j")
    return {"total": total}
