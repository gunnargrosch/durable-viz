from aws_durable_execution_sdk_python import DurableContext, durable_execution


@durable_execution
def handler(event, context: DurableContext):
    callback = context.create_callback(name="runner-job")
    context.step(lambda _: start(callback.callback_id), name="start")

    try:
        # Suspends until the runner posts to /callback.
        result = callback.result()
        status = "completed"
    except CallbackError as err:
        status = "failed"

    context.step(lambda _: terminate(), name="terminate")
    return {"status": status}
