from aws_durable_execution_sdk_python import DurableContext, WithRetryConfig, durable_execution, with_retry
from aws_durable_execution_sdk_python.config import ChildConfig
from aws_durable_execution_sdk_python.retries import RetryStrategyConfig, create_retry_strategy


@durable_execution
def handler(event: dict, context: DurableContext) -> dict:
    context.run_in_child_context(
        lambda child: child.step(lambda sc: 1, name="in-virtual"),
        name="virtual-child",
        config=ChildConfig(is_virtual=True, sub_type="Settlement"),
    )
    context.run_in_child_context(
        lambda child: child.step(lambda sc: 1, name="in-real"),
        name="real-child",
        config=ChildConfig(is_virtual=False),
    )
    context.run_in_child_context(
        lambda child: child.step(lambda sc: 1, name="in-default"),
        name="default-child",
        config=ChildConfig(),
    )

    def attempt_charge(ctx: DurableContext, attempt: int) -> dict:
        return ctx.step(lambda sc: {}, name="charge")

    with_retry(
        context,
        attempt_charge,
        WithRetryConfig(retry_strategy=create_retry_strategy(RetryStrategyConfig(max_attempts=3))),
        name="with-strategy",
    )
    with_retry(context, attempt_charge, WithRetryConfig(), name="default-strategy")
    return {}
