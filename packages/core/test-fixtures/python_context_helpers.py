from aws_durable_execution_sdk_python import DurableContext, durable_execution


def charge(ctx, order):
    ctx.step(lambda _: order, name="charge")
    return audit(ctx, order)


def audit(c, order):
    return c.step(lambda _: order, name="audit")


def unused(ctx, order):
    ctx.step(lambda _: order, name="unused")


@durable_execution
def handler(event: dict, context: DurableContext) -> dict:
    def reserve(durable, item):
        durable.step(lambda _: item, name="reserve")

    context.step(lambda _: 1, name="validate")
    charge(context, event["order"])
    reserve(context, event["item"])
    context.step(lambda _: 2, name="ship")
    return {}
