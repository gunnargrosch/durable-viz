from aws_durable_execution_sdk_python import DurableContext, durable_execution


@durable_execution
def handler(event, context: DurableContext):
    for item in event["items"]:
        if item["bad"]:
            context.step(lambda _: stop(item), name="stop")
            return {"stopped": True}
    return {"stopped": False}
