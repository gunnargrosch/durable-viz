from aws_durable_execution_sdk_python import DurableContext, durable_execution


@durable_execution
def handler(event: dict, context: DurableContext) -> dict:
    # An operand in brackets that closed before the operation: `and` binds outside them.
    a = (event["a"] and event["b"]) and context.step(lambda _: first(event), name="first")

    # An operation inside a call's brackets, on the right of `and`.
    b = event["notify"] and send(context.step(lambda _: second(event), name="second"))

    # An operation inside a list or dict.
    c = event["batch"] and [context.step(lambda _: third(event), name="third")]

    # An operation in a call's argument that is itself a conditional.
    d = send(event["x"] or context.step(lambda _: fourth(event), name="fourth"))
    e = [event["y"] or context.step(lambda _: fifth(event), name="fifth")]

    # A lambda that holds an operation is not run here.
    f = event["lazy"] and (lambda: context.step(lambda _: sixth(event), name="sixth"))

    return {"a": a}
