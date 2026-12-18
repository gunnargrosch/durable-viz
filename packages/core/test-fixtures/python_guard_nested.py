from aws_durable_execution_sdk_python import DurableContext, durable_execution


@durable_execution
def handler(event: dict, context: DurableContext) -> dict:
    context.step(load(event), name="load")

    if event["premium"]:
        context.step(premium(event), name="premium")
        if event["blocked"]:
            return {"status": "blocked"}
    elif event["trial"]:
        return {"status": "trial"}
    else:
        context.step(standard(event), name="standard")

    context.step(finish(event), name="finish")
    return {"status": "ok"}
