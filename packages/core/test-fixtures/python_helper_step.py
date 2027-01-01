from aws_durable_execution_sdk_python import DurableContext, durable_execution


def snapshot_branch(context: DurableContext, dataset: str) -> dict:
    """A branch body for any dataset."""

    def snapshot(step_context) -> dict:
        return {'dataset': dataset}

    return context.step(snapshot, name=f'snapshot_{dataset}')


def unused_helper(context: DurableContext) -> None:
    context.step(lambda _: None, name='never_called')


@durable_execution
def lambda_handler(event: dict, context: DurableContext) -> dict:
    def extract_inventory(branch_context: DurableContext) -> dict:
        return snapshot_branch(branch_context, 'inventory')

    extracts = context.parallel(
        functions=[extract_inventory],
        name='extract_sources',
    )
    context.step(lambda _: None, name='load')
    snapshot_branch(context, 'orders')
    return {'extracts': extracts}
