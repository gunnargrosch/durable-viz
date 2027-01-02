from aws_durable_execution_sdk_python import DurableContext, durable_execution


@durable_execution
def handler(event, context: DurableContext):
    try:
        task = context.step(lambda _: start(), name="start")
        if task["code"] == "ok":
            if task["exit"] == 0:
                return {"status": 200}
            else:
                raise Exception("failed")
        else:
            raise Exception("stopped")
    except Exception as err:
        return {"status": 500}
