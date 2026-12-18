import os

from aws_durable_execution_sdk_python.config import Duration
from aws_durable_execution_sdk_python.context import DurableContext
from aws_durable_execution_sdk_python.execution import durable_execution
from aws_durable_execution_sdk_python_extensions.compute.agentcore import (
    AgentcoreConfig,
    AgentcoreInvokeOptions,
    AgentcoreSession,
    AgentcoreSessionConfig,
    agentcore,
    agentcore_session,
)

RUNTIME_ARN = os.environ["AGENT_RUNTIME_ARN"]


@durable_execution
def handler(event: dict, context: DurableContext) -> dict:
    def pipeline(session: AgentcoreSession, session_context: DurableContext) -> dict:
        build = session.invoke(
            session_context,
            "build",
            job_input={"repo": event["repo"]},
            options=AgentcoreInvokeOptions(
                timeout=Duration.from_minutes(15),
                heartbeat_timeout=Duration.from_seconds(30),
            ),
        )
        session_context.wait(Duration.from_minutes(5), name="pause")
        return session.invoke(
            session_context,
            "test",
            job_input={"build": build},
            options=AgentcoreInvokeOptions(
                timeout=Duration.from_minutes(10),
                heartbeat_timeout=Duration.from_seconds(30),
            ),
        )

    # One job in a new AgentCore Runtime session. The session is stopped when the job ends.
    review = agentcore(
        context,
        "review",
        job_input={"pr": event["pr"]},
        config=AgentcoreConfig(
            agent_runtime_arn=RUNTIME_ARN,
            qualifier="DEFAULT",
            timeout=Duration.from_hours(1),
            heartbeat_timeout=Duration.from_minutes(5),
        ),
    )

    # Several jobs share one runtime session, its memory, and its files.
    session = agentcore_session(
        context,
        "pipeline",
        config=AgentcoreSessionConfig(agent_runtime_arn=RUNTIME_ARN, qualifier="DEFAULT"),
        handler=pipeline,
    )
    return {"review": review, "session": session}
