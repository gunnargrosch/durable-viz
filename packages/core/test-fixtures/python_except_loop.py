from aws_durable_execution_sdk_python import DurableContext, durable_execution


@durable_execution
def handler(event: dict, context: DurableContext) -> dict:
    try:
        context.step(work(event), name="work")
        return {"ok": True}
    except Exception as err:
        for item in event["items"]:
            context.step(undo(item), name="undo")
        return {"ok": False}
