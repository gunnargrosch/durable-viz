from aws_durable_execution_sdk_python import DurableContext, durable_execution


def audit(context: DurableContext, event: dict):
    return context.step(lambda _: record(event), name="audit")


@durable_execution
def handler(event: dict, context: DurableContext) -> dict:
    result = send(context.step(lambda _: first(event), name="first"), audit(context, event), event["ok"] and context.step(lambda _: third(event), name="third"))
    tail = send(audit(context, event), event["late"] or context.step(lambda _: fourth(event), name="fourth"))
    return {"result": result, "tail": tail}
