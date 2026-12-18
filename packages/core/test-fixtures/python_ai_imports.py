import os
import aws_durable_execution_sdk_python_extensions.ai as ai
from aws_durable_execution_sdk_python_extensions import ai as ai2
from aws_durable_execution_sdk_python_extensions.compute import agentcore as ac
import aws_durable_execution_sdk_python_extensions.compute.agentcore as ac2
from aws_durable_execution_sdk_python_extensions.ai.llm import llm as make_llm
from aws_durable_execution_sdk_python_extensions.ai.decider import decider
from aws_durable_execution_sdk_python.context import DurableContext
from aws_durable_execution_sdk_python.execution import durable_execution

d1 = ai.decider()
d2 = ai2.decider()
m1 = make_llm()
d3: "Decider" = decider()


class Triage:
    def __init__(self):
        self.model = make_llm()

    def run(self, context: DurableContext, body):
        return self.model.ask(context, "class-method", body)


def helper(ctx: DurableContext, body):
    return d1.check(ctx, "helper-check", body)


@durable_execution
def handler(event: dict, context: DurableContext):
    local = ai.llm()
    a = d1.classify(
        context,
        "multi-line",
        ["x", "y"],
        event["body"],
        name="multiline-name",
    )
    b = d2.score(context, "score?", ["lo", "hi"], event["body"])
    c = m1.ask(context, "alias-llm")
    e = local.ask(context, "local-llm")
    f = ac.agentcore(context, "ac-attr", job_input={}, config=None)
    g = ac2.agentcore(context, "ac2-attr", job_input={}, config=None)
    h = helper(context, event["body"])
    i = d3.label(context, "annotated", ["a"], "x")
    return {"ok": True}
