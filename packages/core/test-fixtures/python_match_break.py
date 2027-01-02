from aws_durable_execution_sdk_python import DurableContext, durable_execution


@durable_execution
def handler(event: dict, context: DurableContext) -> dict:
    for item in event["items"]:
        match item["type"]:
            case "box":
                match item["size"]:
                    case "huge":
                        break
                    case "small":
                        context.step(lambda _: 1, name="small")
                    case _:
                        continue
                context.step(lambda _: 2, name="boxed")
            case "stop":
                context.step(lambda _: 3, name="stop")
                break
        context.step(lambda _: 4, name="label")
    context.step(lambda _: 5, name="close")
    return {}
