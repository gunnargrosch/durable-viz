from aws_durable_execution_sdk_python.context import DurableContext
from aws_durable_execution_sdk_python.execution import durable_execution
from aws_durable_execution_sdk_python_extensions.ai import decider, llm
from aws_durable_execution_sdk_python_extensions.compute.agentcore import agentcore, agentcore_session

decide = decider()
model = llm()


def pipeline(session, ctx: DurableContext):
    r = model.ask(ctx, "in-session", name="session-ask")
    session.invoke(ctx, "job-in-helper", job_input={}, options=None)
    return r


@durable_execution
def handler(event: dict, context: DurableContext):
    x = decide.check(context, "q", lookup(name="inner"), name="outer")
    y = decide.check(context, "q", {"name": "dict-inner"})
    results = context.map(
        event["items"],
        lambda ctx, item, idx, items: model.ask(ctx, "map-ask", item),
        name="each",
    )
    with_retry = context.run_in_child_context(
        lambda ctx: decide.check(ctx, "child-check", event), name="child"
    )
    agentcore_session(context, "later-defined", config=None, handler=pipeline)
    for item in event["items"]:
        model.ask(context, "loop-ask", item)
    try:
        model.ask(context, "try-ask", event)
    except Exception:
        return {"failed": True}
    return {}
