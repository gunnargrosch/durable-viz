from aws_durable_execution_sdk_python import DurableContext, durable_execution


@durable_execution
def handler(event, context: DurableContext):
    try:
        body = json.loads(event["body"])
    except ValueError:
        body = {}

    try:
        config = load_config()
    except KeyError as err:
        raise ValueError("no config") from err

    context.step(lambda _: work(body), name="work")
    return body
