from aws_durable_execution_sdk_python import DurableContext, durable_execution


@durable_execution
def handler(event: dict, context: DurableContext) -> dict:
    # A condition per case. `case _` is the else. A case that returns ends the run.
    match event["kind"]:
        case "refund":
            context.step(lambda _: refund(event), name="refund")
        case "exchange" | "replace":
            context.step(lambda _: exchange(event), name="exchange")
            return {"status": "exchanged"}
        case {"kind": "gift", "wrap": True}:
            context.step(lambda _: gift(event), name="gift")
        case "void" if event["admin"]:
            return {"status": "void"}
        case _:
            context.step(lambda _: reject(event), name="reject")

    context.step(lambda _: close(event), name="close")

    # A match in a loop: break leaves the loop, continue goes to the next item.
    for item in event["items"]:
        match item["type"]:
            case "skip":
                continue
            case "stop":
                break
            case "pack":
                context.step(lambda _: pack(item), name="pack")
        context.step(lambda _: label(item), name="label")

    # An else with only continue goes back to the loop, past the step after the if.
    for item in event["items"]:
        if item["ready"]:
            context.step(lambda _: ship(item), name="ship")
        else:
            continue
        context.step(lambda _: notify(item), name="notify")

    return {"status": "done"}
