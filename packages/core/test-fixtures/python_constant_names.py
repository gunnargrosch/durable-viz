import os

from aws_durable_execution_sdk_python import DurableContext, durable_execution
from aws_durable_execution_sdk_python.config import Duration

REVIEW_QUEUE_URL = os.environ['REVIEW_QUEUE_URL']

# The gate's operation name.
REVIEW_OPERATION_NAME = 'review'
AUDIT_STEP: str = "audit"
PAUSE_NAME = 'cool-off'


@durable_execution
def lambda_handler(event: dict, context: DurableContext) -> dict:
    LOCAL_STEP = 'prepare'

    def request_review(callback_token: str, callback_context) -> None:
        print(callback_token)

    prepared = context.step(lambda _: event, name=LOCAL_STEP)
    answer = context.wait_for_callback(
        request_review,
        name=REVIEW_OPERATION_NAME,
    )
    context.wait(Duration.from_seconds(5), name=PAUSE_NAME)
    context.step(lambda _: answer, AUDIT_STEP)
    context.step(lambda _: answer, name=UNKNOWN_NAME)
    return {'prepared': prepared}
