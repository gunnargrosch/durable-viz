from aws_durable_execution_sdk_python import DurableContext, durable_execution


@durable_execution
def handler(event: dict, context: DurableContext) -> dict:
    # A finally that returns: the try block, the catch and the way on all end there.
    try:
        context.step(lambda _: charge(event), name="charge")
    except ChargeError:
        context.step(lambda _: void(event), name="void")
    finally:
        context.step(lambda _: release(event), name="release")
        return {"status": "released"}

    context.step(lambda _: never(event), name="never")
