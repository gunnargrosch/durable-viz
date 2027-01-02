from aws_durable_execution_sdk_python import DurableContext, durable_execution


@durable_execution
def handler(event: dict, context: DurableContext) -> dict:
    for item in event["items"]:
        try:
            context.step(lambda _: fetch(item), name="fetch")
            if item["skip"]:
                continue
            if item["stop"]:
                break
            context.step(lambda _: store(item), name="store")
        except FetchError:
            context.step(lambda _: note(item), name="note")
        finally:
            context.step(lambda _: close(item), name="close")
    context.step(lambda _: done(event), name="done")
    return {"ok": True}
