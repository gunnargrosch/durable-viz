"""Example durable function: order processing workflow.

Run: npx durable-viz examples/order_workflow.py --open
"""

from datetime import datetime, timezone

from aws_durable_execution_sdk_python import DurableContext, StepContext, durable_execution, durable_step
from aws_durable_execution_sdk_python.config import Duration, ParallelBranch, WaitForCallbackConfig
from aws_durable_execution_sdk_python.serdes import JsonSerDes


@durable_step
def validate_order(step_context: StepContext, event: dict) -> dict:
    return {**event, "validated": True, "timestamp": datetime.now(timezone.utc).isoformat()}


@durable_step
def review_results(step_context: StepContext, results: list) -> dict:
    return {"ready": True, "results": results}


@durable_step
def fulfill_order(step_context: StepContext, order_id: str) -> dict:
    return {"shipped": True, "trackingId": f"TRK-{order_id}"}


def notify_manager(callback_id: str, order_id: str) -> None:
    print(f"Awaiting approval for {order_id}: {callback_id}")


@durable_execution
def handler(event: dict, context: DurableContext) -> dict:
    # Validate and enrich the order
    order = context.step(validate_order(event), name="validate-order")

    # Check inventory and reserve payment in parallel
    results = context.parallel(
        [
            ParallelBranch(
                func=lambda ctx: ctx.invoke("InventoryFunction", {"items": order["items"]}, name="check-inventory"),
                name="check-inventory",
            ),
            ParallelBranch(
                func=lambda ctx: ctx.invoke("PaymentFunction", {"total": order["total"]}, name="reserve-payment"),
                name="reserve-payment",
            ),
        ],
        name="prepare-order",
    )

    # Synthesize preparation results
    preparation = context.step(review_results(results.get_results()), name="review-results")

    # High-value orders need manager approval
    if event["total"] > 5000:
        approval = context.wait_for_callback(
            lambda callback_id, _ctx: notify_manager(callback_id, event["orderId"]),
            name="manager-approval",
            config=WaitForCallbackConfig(timeout=Duration.from_hours(24), serdes=JsonSerDes()),
        )

        if not approval["approved"]:
            return {"status": "rejected", "orderId": event["orderId"], "notes": approval.get("notes")}

    # Fulfill the order
    shipment = context.step(fulfill_order(event["orderId"]), name="fulfill-order")

    return {"status": "completed", "orderId": event["orderId"], "shipment": shipment}
