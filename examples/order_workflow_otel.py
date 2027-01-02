"""Example durable function: the first steps of the order workflow, with the
OpenTelemetry plugin registered in invocation mode.

Run: npx durable-viz examples/order_workflow_otel.py --open
"""

from aws_durable_execution_sdk_python import DurableContext, StepContext, durable_execution, durable_step
from aws_durable_execution_sdk_python.config import WaitForCallbackConfig
from aws_durable_execution_sdk_python.serdes import JsonSerDes
from aws_durable_execution_sdk_python_otel import OtelPluginConfig, create_otel_plugin_factory


@durable_step
def validate_order(step_context: StepContext, event: dict) -> dict:
    return {**event, "validated": True}


@durable_step
def fulfill_order(step_context: StepContext, order_id: str, approval: dict) -> dict:
    return {"shipped": True, "approved": approval["approved"], "trackingId": f"TRK-{order_id}"}


def notify_manager(callback_id: str, order_id: str) -> None:
    print(f"Awaiting approval for {order_id}: {callback_id}")


@durable_execution(
    plugins=[
        create_otel_plugin_factory(OtelPluginConfig(workflow_span_name="OrderWorkflow"), mode="invocation"),
    ],
)
def handler(event: dict, context: DurableContext) -> dict:
    # Validate the order
    order = context.step(validate_order(event), name="validate-order")

    # The manager approves every order
    approval = context.wait_for_callback(
        lambda callback_id, _ctx: notify_manager(callback_id, event["orderId"]),
        name="manager-approval",
        config=WaitForCallbackConfig(serdes=JsonSerDes()),
    )

    # Fulfill the order
    shipment = context.step(fulfill_order(order["orderId"], approval), name="fulfill-order")

    return {"status": "completed", "orderId": event["orderId"], "shipment": shipment}
