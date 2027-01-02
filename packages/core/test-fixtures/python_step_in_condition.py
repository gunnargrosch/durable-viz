from aws_durable_execution_sdk_python import DurableContext, durable_execution


@durable_execution
def lambda_handler(event: dict, context: DurableContext) -> dict:
    def check_leader(step_context) -> bool:
        return True

    if not context.step(check_leader, name='leader'):
        return {'status': 'ignored'}

    if context.step(lambda _: event.get('fresh'), name='freshness') and event.get('force'):
        context.step(lambda _: None, name='refresh')
    elif event.get('stale'):
        context.step(lambda _: None, name='expire')

    attempts = 0
    while context.step(lambda _: attempts < 3, name='more_work'):
        attempts += 1
        context.step(lambda _: None, name='work')

    context.step(lambda _: None, name='finish')
    return {'status': 'done'}
