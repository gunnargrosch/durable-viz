from aws_durable_execution_sdk_python import DurableContext, durable_execution
from aws_durable_execution_sdk_python.config import StepConfig, WaitForCallbackConfig
from aws_durable_execution_sdk_python.retries import RetryDecision, RetryStrategyConfig, create_retry_strategy


def send_to_paused_queue(info) -> None:
    pass


def retry_and_pause(error: Exception, attempt: int) -> RetryDecision:
    if attempt >= 20:
        return RetryDecision.no_retry()
    return RetryDecision.retry(1, pause=attempt == 5)


def retry_plain(error: Exception, attempt: int) -> RetryDecision:
    return RetryDecision.retry(1)


@durable_execution
def handler(event: dict, context: DurableContext) -> dict:
    config = StepConfig(
        retry_strategy=create_retry_strategy(RetryStrategyConfig(max_attempts=3, pause_every=1)),
        on_pause=send_to_paused_queue,
    )
    context.step(lambda _: 1, name="hook", config=config)
    context.step(
        lambda _: 1,
        name="every",
        config=StepConfig(retry_strategy=create_retry_strategy(RetryStrategyConfig(max_attempts=10, pause_every=3))),
    )
    context.step(lambda _: 1, name="custom", config=StepConfig(retry_strategy=retry_and_pause))
    context.step(lambda _: 1, name="plain", config=StepConfig(retry_strategy=retry_plain))
    context.step(lambda _: 1, name="none")
    context.wait_for_callback(lambda cb, ctx: None, name="approval", config=WaitForCallbackConfig(on_pause=send_to_paused_queue))
    return {}
