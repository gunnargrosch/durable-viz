from aws_durable_execution_sdk_python import DurableContext, durable_execution


@durable_execution
def lambda_handler(event: dict, context: DurableContext) -> dict:
    work_items = event['items']

    def process(item_context: DurableContext, item, index, items):
        return item_context.step(lambda _: item, name='process_item')

    results = context.map(work_items, process)
    summary = context.step(lambda _: results)
    named = context.step(lambda _: results, name=event['name'])
    context.parallel([process])
    context.map(load_items(event), process)
    context.wait(seconds(5))
    return {'results': results, 'summary': summary, 'named': named}
