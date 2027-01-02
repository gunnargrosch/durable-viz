"""Example durable function: order processing with the config options of each operation.

Run: npx durable-viz examples/order_workflow_config.py --open
"""

from aws_durable_execution_sdk_python import (
    DurableContext,
    StepContext,
    WithRetryConfig,
    durable_execution,
    durable_step,
    with_retry,
)
from aws_durable_execution_sdk_python.config import (
    CallbackConfig,
    ChildConfig,
    CompletionConfig,
    Duration,
    InvokeConfig,
    MapConfig,
    NestingType,
    StepConfig,
    StepSemantics,
)
from aws_durable_execution_sdk_python.retries import RetryStrategyConfig, create_retry_strategy
from aws_durable_execution_sdk_python.serdes import JsonSerDes
from aws_durable_execution_sdk_python.waits import WaitForConditionConfig, WaitForConditionDecision


@durable_step
def validate_order(step_context: StepContext, event: dict) -> dict:
    return {**event, "validated": True}


@durable_step
def reserve_item(step_context: StepContext, item: str) -> dict:
    return {"item": item, "reserved": True}


@durable_step
def close_ledger(step_context: StepContext) -> dict:
    return {"closed": True}


@durable_step
def charge_payment(step_context: StepContext, total: float) -> dict:
    return {"charged": True, "total": total}


@durable_step
def notify_manager(step_context: StepContext, order_id: str, callback_id: str) -> dict:
    step_context.logger.info("Awaiting approval", extra={"order_id": order_id, "callback_id": callback_id})
    return {"notified": True}


@durable_step
def pack_order(step_context: StepContext) -> dict:
    return {"packed": True}


@durable_step
def send_confirmation(step_context: StepContext) -> dict:
    return {"sent": True}


@durable_execution
def handler(event: dict, context: DurableContext) -> dict:
    # Validate the order once per attempt, even when the step is retried
    order = context.step(
        validate_order(event),
        name="validate-order",
        config=StepConfig(step_semantics=StepSemantics.AT_MOST_ONCE_PER_RETRY, sub_type="OrderValidation"),
    )

    # Reserve each item, four at a time, and tolerate two failures
    reservations = context.map(
        order["items"],
        lambda ctx, item, index, items: ctx.step(reserve_item(item), name="reserve-item"),
        name="reserve-items",
        config=MapConfig(
            nesting_type=NestingType.FLAT,
            completion_config=CompletionConfig(tolerated_failure_count=2),
            max_concurrency=4,
        ),
    )

    # Start fulfillment in another durable function, as a tenant
    fulfillment = context.invoke(
        "tenant-fulfillment",
        {"orderId": order["orderId"]},
        name="start-fulfillment",
        config=InvokeConfig(tenant_id="tenant-abc-123"),
    )

    # Settle the ledger in a child context that writes no record of its own
    settlement = context.run_in_child_context(
        lambda child: child.step(close_ledger(), name="close-ledger"),
        name="settlement",
        config=ChildConfig(is_virtual=True, sub_type="Settlement"),
    )

    # Poll until the shipment is ready
    shipment = context.wait_for_condition(
        lambda state, check_context: {"polls": state["polls"] + 1},
        WaitForConditionConfig(
            initial_state={"polls": 0},
            wait_strategy=lambda state, attempt: (
                WaitForConditionDecision.stop_polling()
                if state["polls"] >= 2
                else WaitForConditionDecision.continue_waiting(Duration.from_seconds(1))
            ),
        ),
        name="await-shipment",
    )

    # Ask a manager to approve, and wait for the answer
    callback = context.create_callback(name="manager-approval", config=CallbackConfig(serdes=JsonSerDes()))
    context.step(notify_manager(order["orderId"], callback.callback_id), name="notify-manager")
    approval = callback.result()

    # Charge the payment, and run the whole block again when it fails
    def charge(ctx: DurableContext, attempt: int) -> dict:
        return ctx.step(charge_payment(order["total"]), name="charge-payment")

    payment = with_retry(
        context,
        charge,
        WithRetryConfig(retry_strategy=create_retry_strategy(RetryStrategyConfig(max_attempts=3))),
        name="retry-payment",
    )

    # The Python SDK has no combinator, so the order is packed and its label created one after the other
    packed = context.step(pack_order(), name="pack-order")
    label = context.invoke("ShippingFunction", {"orderId": order["orderId"]}, name="create-label")

    context.step(send_confirmation(), name="send-confirmation")

    return {
        "status": "completed" if approval["approved"] else "rejected",
        "orderId": order["orderId"],
        "reserved": reservations.success_count,
        "fulfillment": fulfillment,
        "settlement": settlement,
        "payment": payment,
        "shipment": shipment,
        "packed": packed,
        "label": label,
    }
