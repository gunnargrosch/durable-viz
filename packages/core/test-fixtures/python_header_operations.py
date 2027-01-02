from aws_durable_execution_sdk_python import DurableContext, durable_execution


@durable_execution
def handler(event: dict, context: DurableContext) -> dict:
    # An if header over several lines.
    if context.step(
        lambda _: check_stock(event),
        name="check-stock",
    ):
        context.step(lambda _: reserve(event), name="reserve")
    # An elif header with an operation: it runs when the if condition is false.
    elif context.step(lambda _: check_backorder(event), name="check-backorder"):
        context.step(lambda _: backorder(event), name="backorder")
    else:
        context.step(lambda _: reject(event), name="reject")

    # Two calls in one header: the second runs only when the first is true.
    if context.step(lambda _: is_member(event), name="is-member") and context.step(lambda _: has_credit(event), name="has-credit"):
        context.step(lambda _: discount(event), name="discount")

    # The right of and/or runs only sometimes.
    notified = event["notify"] and context.step(lambda _: notify(event), name="notify")
    address = event["address"] or context.step(lambda _: look_up(event), name="look-up")

    # The branches of a conditional expression.
    label = context.step(lambda _: express(event), name="express") if event["rush"] else context.step(lambda _: standard(event), name="standard")
    tax = event["tax"] if event["known"] else context.step(lambda _: compute_tax(event), name="compute-tax")

    return event["paid"] and context.step(lambda _: receipt(event), name="receipt")
