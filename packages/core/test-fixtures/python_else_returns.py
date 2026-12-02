from aws_durable_execution_sdk_python import DurableContext, durable_execution


@durable_execution
def handler(event: dict, context: DurableContext) -> dict:
    context.step(load(event), name="load")

    if event["vip"]:
        context.step(vip(event), name="vip")
    else:
        context.step(reject(event), name="reject")
        return {"status": "rejected"}

    if event["urgent"]:
        context.step(rush(event), name="rush")
    else:
        return {"status": "skipped"}

    return context.step(finish(event), name="finish")
