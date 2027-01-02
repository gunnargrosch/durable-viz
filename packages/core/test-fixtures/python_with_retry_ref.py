from aws_durable_execution_sdk_python import DurableContext, durable_execution
from aws_durable_execution_sdk_python.config import StepConfig
from aws_durable_execution_sdk_python.retries import with_retry


@durable_execution
def lambda_handler(event: dict, context: DurableContext) -> dict:
    observed = context.step(lambda _: {'status': 'RUNNING'}, name='export_ready')
    if observed['status'] != 'READY':
        return {'status': 'export-unavailable'}

    def drain_export(child_context: DurableContext, _attempt: int) -> int:
        """Mints the url, then stores the records."""

        def mint_url(step_context) -> str:
            return 'https://example.test/export'

        download_url = child_context.step(
            mint_url,
            name='mint_download_url',
            config=StepConfig(),
        )

        def store_records(step_context) -> int:
            return len(download_url)

        return child_context.step(
            store_records,
            name='store_records',
            config=StepConfig(),
        )

    def publish(child_context: DurableContext) -> None:
        child_context.step(lambda _: None, name='publish_result')

    written = with_retry(
        context,
        drain_export,
        name='drain',
    )
    context.run_in_child_context(publish, name='announce')
    return {'status': 'synced', 'records': written}
