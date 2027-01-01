from aws_durable_execution_sdk_python import DurableContext, durable_execution


@durable_execution
def handler(event, context: DurableContext):
    for record in event["records"]:
        check = context.step(lambda _: validate(record), name="validate")

        if check.get("skip"):
            log("skipped")
            continue

        if not check["ok"]:
            context.step(lambda _: reject(record), name="reject")
            continue

        context.step(lambda _: enrich(record), name="enrich")
        context.step(lambda _: notify(record), name="notify")

    for other in event["others"]:
        if other.hidden: continue
        context.step(lambda _: handle(other), name="handle")
        if other.last:
            continue

    return {"done": True}
