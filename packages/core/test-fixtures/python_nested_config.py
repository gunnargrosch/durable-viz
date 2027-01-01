from aws_durable_execution_sdk_python import DurableContext, durable_execution
from aws_durable_execution_sdk_python.config import CompletionConfig, NestingType, ParallelConfig


@durable_execution
def handler(event: dict, context: DurableContext) -> dict:
    context.parallel(
        [
            lambda c: c.parallel(
                [lambda cc: cc.step(lambda _: 1, name="deep")],
                name="inner",
                config=ParallelConfig(nesting_type=NestingType.FLAT),
            ),
        ],
        name="outer",
        config=ParallelConfig(completion_config=CompletionConfig.first_successful()),
    )
    return {}
