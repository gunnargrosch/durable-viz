from aws_durable_execution_sdk_python import DurableContext, durable_execution


@durable_execution
def handler(event, context: DurableContext):
    context.step(lambda _: converse("x"), "generate joke")
    context.step(lambda _, a=1, b=2: a, f"review {event['n']}", StepConfig())
    context.wait(Duration.from_seconds(5), "pause")
    context.wait(Duration.from_seconds(1))
    context.map(ITEMS, lambda ctx, item, idx, items: item, "map items")
    context.parallel([lambda ctx: ctx.step(lambda _: 1, "a"), lambda ctx: ctx.step(lambda _: 2, "b")], "fan out")
    context.run_in_child_context(lambda child: child.step(lambda _: 1, "inner"), "child work")
    context.wait_for_callback(submit, "await human")
    context.create_callback("callback-name")
    context.wait_for_condition(check, WaitForConditionConfig(), "poll job")
    context.step(lambda _: 1, name="keyword wins")
    context.step(fn(1, 2))
