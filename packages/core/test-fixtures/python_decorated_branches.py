from aws_durable_execution_sdk_python import DurableContext, durable_execution


@durable_parallel_branch(name="check-stock")
def stock_branch(ctx: DurableContext, order: dict) -> dict:
    return ctx.step(check_stock(order), name="check-stock-step")


@durable_parallel_branch(name="check-fraud")
def fraud_branch(ctx: DurableContext, order: dict) -> dict:
    # Two steps in sequence inside one branch.
    profile = ctx.step(load_profile(order), name="load-profile")
    return ctx.step(score_fraud(order, profile), name="score-fraud")


@durable_execution
def handler(event: dict, context: DurableContext) -> dict:
    order = context.step(load_order(event), name="load-order")
    results = context.parallel(
        functions=[
            stock_branch(order),
            fraud_branch(order),
        ],
        name="run-checks",
    )
    return context.step(finish(results), name="finish")
