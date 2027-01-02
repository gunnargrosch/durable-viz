from aws_durable_execution_sdk_python import DurableContext, durable_execution


@durable_execution
def handler(event, context: DurableContext):
    for job in event["jobs"]:
        status = context.step(lambda _: poll(job), name="poll")
        if status["done"]:
            break
        context.wait(Duration.from_seconds(5), "pause")
        if status["failed"]: break

    while True:
        result = context.step(lambda _: try_once(), name="try")
        if result["ok"]:
            context.step(lambda _: save(result), name="save")
            break
        context.wait(Duration.from_seconds(1), "backoff")

    return context.step(lambda _: finish(), name="finish")
