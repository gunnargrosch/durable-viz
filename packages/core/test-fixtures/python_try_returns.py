from aws_durable_execution_sdk_python import DurableContext, durable_execution


@durable_execution
def handler(event, context: DurableContext):
    callback = context.create_callback(name="wait-for-ack")
    context.step(lambda _: notify(), name="notify")

    try:
        result = callback.result()
        if isinstance(result, str):
            try:
                data = json.loads(result)
            except ValueError as err:
                data = {}
        context.step(lambda _: resolve(data), name="resolve-acknowledged")
        return {"status": "acknowledged"}
    except CallbackError:
        print("timed out")

    context.step(lambda _: resolve_timeout(), name="resolve-timeout")
    return {"status": "timeout"}
