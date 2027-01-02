from aws_durable_execution_sdk_python import DurableContext, durable_execution
from aws_durable_execution_sdk_python.config import StepConfig, WaitForCallbackConfig
from aws_durable_execution_sdk_python.retries import RetryPresets, RetryStrategyConfig, create_retry_strategy

pausing = create_retry_strategy(RetryStrategyConfig(max_attempts=5, pause_every=2))


@durable_execution(default_retry_strategy=pausing)
def handler(event: dict, context: DurableContext) -> dict:
    # A step with no retry strategy of its own takes the handler's default, which pauses.
    context.step(lambda _: load(event), name="load")
    context.step(lambda _: quick(event), name="quick", config=StepConfig(retry_strategy=RetryPresets.none()))
    # So does the submitter step of a wait for callback.
    context.wait_for_callback(lambda callback_id, _: send(callback_id), name="approval")
    context.wait_for_callback(
        lambda callback_id, _: send(callback_id),
        name="own-approval",
        config=WaitForCallbackConfig(retry_strategy=RetryPresets.none()),
    )
    context.wait(seconds(5), name="pause")
    return {}
