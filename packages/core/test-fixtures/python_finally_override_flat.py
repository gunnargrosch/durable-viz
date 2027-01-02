from aws_durable_execution_sdk_python import DurableContext, durable_execution


@durable_execution
def handler(event: dict, context: DurableContext) -> dict:
    # A try with only a finally that raises.
    try:
        context.step(lambda _: hold(event), name="hold")
    finally:
        context.step(lambda _: unlock(event), name="unlock")
        raise RuntimeError("unlocked")
