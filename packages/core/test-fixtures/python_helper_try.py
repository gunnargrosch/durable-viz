from aws_durable_execution_sdk_python import DurableContext, durable_execution


def reserve(context: DurableContext, event: dict):
    try:
        context.step(lambda _: lock(event), name="lock")
    except LockError:
        context.step(lambda _: back_off(event), name="back-off")


@durable_execution
def handler(event: dict, context: DurableContext) -> dict:
    # A helper with a try runs at each call site, so its try is drawn at each.
    reserve(context, event)
    context.step(lambda _: pay(event), name="pay")
    reserve(context, event)
    return {"status": "done"}
