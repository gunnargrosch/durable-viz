from aws_durable_execution_sdk_python import DurableContext, durable_execution


@durable_execution
def handler(event: dict, context: DurableContext) -> dict:
    # An else that only raises, in a try: the error goes to the except clause.
    try:
        if event["known"]:
            context.step(lambda _: process(event), name="process")
        else:
            raise ValueError("unknown")
    except ValueError:
        context.step(lambda _: report(event), name="report")

    # The same outside a try ends the run.
    if event["ready"]:
        context.step(lambda _: ship(event), name="ship")
    else:
        raise RuntimeError("not ready")

    return {"status": "done"}
