from aws_durable_execution_sdk_python import DurableContext, durable_execution


def make_branch(region):
    def branch(ctx: DurableContext):
        return ctx.step(lambda _: deploy(region), name=f"deploy-{region}")
    return branch


@durable_execution
def handler(event: dict, context: DurableContext) -> dict:
    # A loop body on the header line.
    for item in event["items"]: context.step(lambda _: pack(item), name="pack")
    while event["pending"]: context.wait(seconds(5), name="poll")

    # A comprehension whose element calls an operation runs once per item.
    labels = [context.step(lambda _: label(item), name="label") for item in event["items"]]

    # Branches added in a loop, and a list built from a comprehension.
    branches = []
    for region in event["regions"]:
        branches.append(make_branch(region))
    branches.append(lambda ctx: ctx.step(lambda _: audit(event), name="audit"))
    context.parallel(branches, name="deploy-all")

    checks = [lambda ctx, name=name: ctx.step(lambda _: run(name), name="check") for name in event["checks"]]
    context.parallel(checks, name="check-all")

    return {"status": "done"}
