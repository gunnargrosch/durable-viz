"""
Try/except around durable steps. Each except clause is drawn as an error edge from the try
block. The input's "mode" picks the path.
"""

from aws_durable_execution_sdk_python import DurableContext, durable_execution
from aws_durable_execution_sdk_python.config import StepConfig
from aws_durable_execution_sdk_python.exceptions import StepError
from aws_durable_execution_sdk_python.retries import RetryPresets


@durable_execution
def handler(event: dict, context: DurableContext) -> dict:
    mode = event.get("mode", "ok")

    def charge(_step_context):
        # "fail-second": the second step in the block fails.
        if mode == "fail-second":
            raise RuntimeError("Card declined")
        return {"charged": True}

    def notify(_step_context):
        # "rethrow": the notification fails.
        if mode == "rethrow":
            raise RuntimeError("Mail service down")
        return {"notified": True}

    # The second step fails, and the typed clause compensates. The step doesn't retry.
    try:
        context.step(lambda _: {"reserved": True}, name="reserve-stock")
        context.step(charge, name="charge-card", config=StepConfig(retry_strategy=RetryPresets.none()))
    except StepError:
        context.step(lambda _: {"released": True}, name="release-stock")
    except:
        context.step(lambda _: {"cancelled": True}, name="cancel-order")

    context.step(lambda _: {"recorded": True}, name="record-order")

    # The catch has no durable work and rethrows, so a failure here ends the run.
    try:
        context.step(notify, name="notify-customer", config=StepConfig(retry_strategy=RetryPresets.none()))
    except StepError as error:
        context.logger.error("Notification failed")
        raise

    return context.step(lambda _: {"done": True}, name="finish")
