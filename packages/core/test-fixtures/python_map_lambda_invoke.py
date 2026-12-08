from aws_durable_execution_sdk_python import DurableContext, durable_execution
from aws_durable_execution_sdk_python.config import InvokeConfig


@durable_execution
def handler(event: dict, context: DurableContext) -> dict:
    context.map(
        event["orders"],
        lambda ctx, item, idx, items: ctx.step(lambda sc: {}, name=f"process-{idx}"),
        name="batch-process",
    )
    context.map(event["orders"], lambda ctx, item, idx, items: ctx.step(lambda sc: {}, name=f"ship-{idx}"), name="ship-all")
    result = context.invoke(
        function_name="fulfillment-service",
        payload={"order_id": event["order_id"]},
        name="invoke_fulfillment",
        config=InvokeConfig(tenant_id="tenant-1"),
    )
    context.invoke("audit-fn", {"id": 1})
    return result
