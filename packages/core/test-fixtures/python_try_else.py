from aws_durable_execution_sdk_python import DurableContext, durable_execution


@durable_execution
def handler(event: dict, context: DurableContext) -> dict:
    # The else block runs when the try block raised nothing. An error in it isn't caught.
    try:
        context.step(lambda _: lock(event), name="lock")
    except LockError:
        context.step(lambda _: back_off(event), name="back-off")
    else:
        context.step(lambda _: confirm(event), name="confirm")
        if event["strict"]:
            raise RuntimeError("strict")

    # An else block that returns ends the run after it.
    try:
        context.step(lambda _: reserve(event), name="reserve")
    except StockError:
        context.step(lambda _: release(event), name="release")
    else:
        context.step(lambda _: ship(event), name="ship")
        return {"status": "shipped"}

    # A try block that ends with if and then a return, and a catch that ends the same way.
    try:
        context.step(lambda _: pack(event), name="pack")
        if event["gift"]:
            context.step(lambda _: wrap(event), name="wrap")
        return {"status": "packed"}
    except PackError:
        if event["retry"]:
            context.step(lambda _: repack(event), name="repack")
        return {"status": "failed"}
