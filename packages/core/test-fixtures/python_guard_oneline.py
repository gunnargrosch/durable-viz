from aws_durable_execution_sdk_python import DurableContext, durable_execution

@durable_execution
def handler(event, context: DurableContext):
    context.step(lambda _: 1, name="load")
    if event["skip"]: return context.step(lambda _: 3, name="skip-step")
    if event["x"]: return {"skipped": True}
    return context.step(lambda _: 2, name="finish")
