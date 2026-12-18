from aws_durable_execution_sdk_python.context import DurableContext
from aws_durable_execution_sdk_python.execution import durable_execution
from aws_durable_execution_sdk_python_extensions.ai import decider, llm, sagemaker_transport

# Create the helpers once, when the module loads.
decide = decider(transport=sagemaker_transport("strands-decider-2b-qwen3-5-v1-2610"))
model = llm()


@durable_execution
def handler(ticket: dict, context: DurableContext) -> dict:
    # Each call is one durable step. A replay returns the checkpointed answer.
    team = decide.classify(context, "Which team?", ["billing", "returns", "other"], ticket["body"])
    wants_human = decide.check(context, "Is the customer asking for a human?", ticket["body"], name="wants-human")
    if wants_human:
        return {"team": team, "escalate": True}
    summary = model.ask(context, "Summarize in one sentence.", ticket["body"])
    return {"team": team, "summary": summary}
