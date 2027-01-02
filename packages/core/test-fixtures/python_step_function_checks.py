from aws_durable_execution_sdk_python import DurableContext, durable_execution


@durable_execution
def handler(event, context: DurableContext):
    def validate(_):
        if not event:
            raise ValueError("empty")
        return True

    def retry_strategy(error, attempt):
        if attempt > 3:
            return RetryDecision.no_retry()
        return RetryDecision.retry(5)

    async def check_status(state, ctx):
        if state["done"]:
            return state
        return state

    context.step(validate, name="validate")
    if event.get("premium"):
        context.step(lambda _: 1, name="premium")
    context.step(lambda _: 2, name="finish", config=StepConfig(retry_strategy=retry_strategy))
