"""Example durable function: a short workflow that fans out into parallel checks.

Run: npx durable-viz examples/order_parallel.py --open
"""

from aws_durable_execution_sdk_python import DurableContext, StepContext, durable_execution, durable_step
from aws_durable_execution_sdk_python.config import ParallelBranch


@durable_step
def validate_order(step_context: StepContext, event: dict) -> dict:
    return {**event, "validated": True}


@durable_step
def confirm_order(step_context: StepContext, results: list) -> dict:
    return {"confirmed": True, "results": results}


@durable_execution
def handler(event: dict, context: DurableContext) -> dict:
    order = context.step(validate_order(event), name="validate-order")

    checks = context.parallel(
        [
            ParallelBranch(
                func=lambda ctx: ctx.invoke("InventoryFunction", {"items": order["items"]}, name="check-inventory"),
                name="check-inventory",
            ),
            ParallelBranch(
                func=lambda ctx: ctx.invoke("PaymentFunction", {"total": order["total"]}, name="reserve-payment"),
                name="reserve-payment",
            ),
            ParallelBranch(
                func=lambda ctx: ctx.invoke("FraudFunction", {"orderId": order["orderId"]}, name="screen-fraud"),
                name="screen-fraud",
            ),
            ParallelBranch(
                func=lambda ctx: ctx.invoke("ShippingFunction", {"items": order["items"]}, name="quote-shipping"),
                name="quote-shipping",
            ),
        ],
        name="run-checks",
    )

    confirmation = context.step(confirm_order(checks.get_results()), name="confirm-order")

    return {"status": "completed", "orderId": event["orderId"], "confirmation": confirmation}
