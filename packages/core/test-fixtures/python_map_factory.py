from aws_durable_execution_sdk_python import DurableContext, durable_execution


def process_branch(region: str = "US"):
    """Build the per-item branch as a closure."""

    def process_item(ctx: DurableContext, item: dict, index: int, items) -> dict:
        return ctx.step(enrich(item, region), name=f"enrich-{item['id']}")

    return process_item


@durable_execution
def handler(event: dict, context: DurableContext) -> dict:
    items = context.step(plan(event), name="plan")
    result = context.map(
        inputs=items,  # list[BatchItem] of work to do
        func=process_branch("US"),
        name="enrich-items",
    )
    return context.step(write(result), name="write")
