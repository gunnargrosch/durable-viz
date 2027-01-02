from aws_durable_execution_sdk_python import DurableContext, durable_execution


@durable_execution
def handler(event: dict, context: DurableContext) -> dict:
    # A raise in a guard goes to the catch. One outside a try ends the run.
    if not event.get("id"):
        raise ValueError("missing id")

    try:
        order = context.step(lambda _: load(event), name="load")
        if order["blocked"]:
            raise ValueError("blocked")
        context.step(lambda _: charge(order), name="charge")
    except ValueError:
        context.step(lambda _: reject(event), name="reject")

    # A branch that ends with raise after durable work goes to the catch too.
    try:
        if event["strict"]:
            context.step(lambda _: audit(event), name="audit")
            raise RuntimeError("audit failed")
        context.step(lambda _: ship(event), name="ship")
    except RuntimeError:
        context.step(lambda _: alert(event), name="alert")

    # A catch that rethrows inside an outer try goes to the outer catch.
    try:
        try:
            context.step(lambda _: reserve(event), name="reserve")
        except KeyError:
            raise
        context.step(lambda _: confirm(event), name="confirm")
    except Exception:
        context.step(lambda _: cancel(event), name="cancel")

    # A catch that rethrows after durable work ends the run.
    try:
        context.step(lambda _: sync(event), name="sync")
    except TimeoutError:
        context.step(lambda _: log_timeout(event), name="log-timeout")
        raise

    return {"status": "done"}
