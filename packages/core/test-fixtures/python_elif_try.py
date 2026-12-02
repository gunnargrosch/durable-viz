from aws_durable_execution_sdk_python import DurableContext, durable_execution


@durable_execution
def handler(event: dict, context: DurableContext) -> dict:
    order = context.step(load(event), name="load")

    try:
        context.step(charge(order), name="charge")
    except PaymentError:
        context.step(refund(order), name="refund")
        return {"status": "failed"}

    if order["vip"]:
        context.step(vip_perk(order), name="vip-perk")
    elif order["total"] > 100:
        context.step(discount(order), name="discount")
        try:
            context.step(notify(order), name="notify")
        except NotifyError:
            context.step(log_failure(order), name="log-failure")
        except (QueueError, TimeoutError) as error:
            context.step(log_other(order), name="log-other")
    else:
        context.step(standard(order), name="standard")

    return context.step(finish(order), name="finish")
