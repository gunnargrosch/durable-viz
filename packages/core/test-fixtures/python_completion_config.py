from aws_durable_execution_sdk_python import DurableContext, durable_execution
from aws_durable_execution_sdk_python.config import CompletionConfig, MapConfig, ParallelConfig


@durable_execution
def handler(event: dict, context: DurableContext) -> dict:
    context.map(
        event["items"],
        lambda ctx, item, index, items: ctx.step(lambda _: item, name="item"),
        name="thresholds",
        config=MapConfig(
            completion_config=CompletionConfig(
                min_successful=3,
                tolerated_failure_count=2,
                tolerated_failure_percentage=10,
            )
        ),
    )
    context.parallel(
        [lambda ctx: 1, lambda ctx: 2],
        name="one",
        config=ParallelConfig(completion_config=CompletionConfig(min_successful=1)),
    )
    context.parallel(
        [lambda ctx: 1, lambda ctx: 2],
        name="factory",
        config=ParallelConfig(completion_config=CompletionConfig.first_successful()),
    )
    return {}
