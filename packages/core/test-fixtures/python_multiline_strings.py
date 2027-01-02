from aws_durable_execution_sdk_python import DurableContext, durable_execution


@durable_execution
def handler(event, context: DurableContext):
    """Runs the flow.

Uses context.invoke() calls, and context.step() must wrap IDs.
    """
    context.step(lambda _: 1, name="before")

    def notify(callback_id, ctx):
        sns.publish(
            Message=f"""
APPROVAL REQUEST

Request ID: {callback_id}
""",
            Subject=f'''
Subject line
''',
        )
        raw = r"""
context.wait(Duration.from_seconds(1))
"""

    # context.wait(Duration.from_seconds(5), "in a comment")
    text = 'a # not a comment'
    cb = context.create_callback(name="wait-for-approval")
    notify(cb.callback_id, context)
    return context.step(lambda _: 2, name="after")
