from aws_durable_execution_sdk_python import DurableContext, durable_execution


# DV-53: a call that starts on the line that closes an earlier call.
@durable_execution
def handler(event, context: DurableContext):
    first, second = context.step(
        lambda _: 1, name="p"), context.step(
        lambda _: 2, name="q")
    return first + second
