from aws_durable_execution_sdk_python import DurableContext, durable_execution


@durable_execution
def handler(event: dict, context: DurableContext) -> dict:
    context.step(load(event), name="load")

    if event["skip"]:
        return {"status": "skipped"}

    context.step(finish(event), name="finish")
    return {"status": "ok"}
